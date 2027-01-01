import type { AddressBook, ContactDetail, GroupSummary } from '../../contacts';
import type { CacheOperationPriority } from '../../storage/cache-db';
import type { DiskFullGuard } from '../../storage/disk-full';
import type { SqliteBindValue, SqliteTransaction } from '../../storage/types';
import { writeCacheValueEnvelopeTx } from '../core/cache-values';
import type { StoreCoreBundle } from '../core/index';
import type {
  StoreSyncReconcileDelegate,
  StoreSyncReconcileDelegateContext,
  StoreSyncReconcileDelegateResult,
} from '../core/reconcile-coordinator';
import type { FenceToken, TombstoneFenceRegistry } from '../core/tombstone-fence';
import type { StoreSyncChange, StoreWriteSkipReason } from '../core/types';
import {
  CONTACTS_CACHED_ADDRESS_BOOKS_KEY,
  CONTACTS_CACHED_GROUPS_KEY,
  dedupeIds,
  deleteAffectedCachedIndexKeysTx,
  evictContactsInTx,
  isPlainRecord,
  nullableText,
  parseJsonStringArray,
  persistCacheWriteSafely,
  readCachedAddressBooksEnvelopeTx,
  readCachedGroupsEnvelopeTx,
  safeJsonParse,
  upsertContactDetailInTx,
  type ContactsIndexInvalidationTracker,
  type ContactsSyncStateTracker,
} from './contacts-read-fetch';

export interface ContactsProjectionsReconcileDeps {
  readonly core: StoreCoreBundle;
  readonly onBackgroundError?: (error: unknown) => void;
  readonly indexInvalidation?: ContactsIndexInvalidationTracker;
  readonly syncState?: ContactsSyncStateTracker;
}

export interface UpsertContactFromDetailOptions {
  /**
   * Optional pre-captured fence token (capture via `store.captureFenceToken()`
   * strictly BEFORE sending interactive create/edit/restore HTTP requests).
   */
  readonly fetchToken?: FenceToken;
  /**
   * Optional pre-captured rebuild generation (capture via `store.captureGeneration()`
   * strictly BEFORE sending interactive HTTP requests).
   */
  readonly expectedGeneration?: number;
  /** Optional explicit Contact Group IDs (omitting preserves same-book groups and resets on book change). */
  readonly groupIds?: readonly string[];
  readonly priority?: CacheOperationPriority;
  readonly signal?: AbortSignal;
  readonly diskFullGuard?: DiskFullGuard;
  readonly backgroundCacheWrite?: boolean;
  readonly now?: string;
}

export interface UpsertContactFromDetailResult {
  readonly ok: boolean;
  readonly skipped: boolean;
  readonly stoppedReason: StoreWriteSkipReason | null;
  readonly error?: unknown;
  readonly contactId: string;
  readonly written: boolean;
  readonly droppedByFence: boolean;
  readonly droppedAsStale: boolean;
  readonly indexKeysDeleted: number;
}

export interface EvictContactsOptions {
  /** When `true` (default), synchronously fences evicted Contact IDs. */
  readonly fence?: boolean;
  readonly priority?: CacheOperationPriority;
  readonly expectedGeneration?: number;
  readonly signal?: AbortSignal;
  readonly diskFullGuard?: DiskFullGuard;
}

export interface EvictContactsResult {
  readonly ok: boolean;
  readonly skipped: boolean;
  readonly stoppedReason: StoreWriteSkipReason | null;
  readonly error?: unknown;
  readonly deletedIds: readonly string[];
  readonly bulkDeleted: number;
  readonly ftsDeleted: number;
  readonly recentItemsRemoved: number;
  readonly indexKeysDeleted: number;
}

export interface EvictAddressBookOptions {
  /** When `true` (default), synchronously fences ONLY `bookId` (`O(1)`). */
  readonly fence?: boolean;
  readonly priority?: CacheOperationPriority;
  readonly expectedGeneration?: number;
  readonly signal?: AbortSignal;
  readonly diskFullGuard?: DiskFullGuard;
  readonly now?: string;
}

export interface EvictAddressBookResult {
  readonly ok: boolean;
  readonly skipped: boolean;
  readonly stoppedReason: StoreWriteSkipReason | null;
  readonly error?: unknown;
  readonly bookId: string;
  readonly bulkDeleted: number;
  readonly ftsDeleted: number;
  readonly recentItemsRemoved: number;
  readonly indexKeysDeleted: number;
}

export interface RemoveContactGroupOptions {
  /** When `true` (default), synchronously fences `groupId`. */
  readonly fence?: boolean;
  readonly priority?: CacheOperationPriority;
  readonly expectedGeneration?: number;
  readonly signal?: AbortSignal;
  readonly diskFullGuard?: DiskFullGuard;
  readonly now?: string;
}

export interface RemoveContactGroupResult {
  readonly ok: boolean;
  readonly skipped: boolean;
  readonly stoppedReason: StoreWriteSkipReason | null;
  readonly error?: unknown;
  readonly groupId: string;
  readonly bulkUpdated: number;
  readonly ftsUpdated: number;
  readonly indexKeysDeleted: number;
}

export interface EvictAddressBookInTxOptions {
  readonly bookId: string;
  readonly fences: TombstoneFenceRegistry;
  readonly fenceEpoch?: FenceToken;
  readonly shouldFenceBook?: boolean;
  readonly now?: string;
  readonly onIndexInvalidated?: () => void;
}

export interface EvictAddressBookInTxResult {
  readonly bulkDeleted: number;
  readonly ftsDeleted: number;
  readonly recentItemsRemoved: number;
  readonly indexKeysDeleted: number;
}

export interface RemoveGroupInTxOptions {
  readonly groupId: string;
  readonly fences: TombstoneFenceRegistry;
  readonly fenceEpoch?: FenceToken;
  readonly shouldFenceGroup?: boolean;
  readonly now?: string;
  readonly onIndexInvalidated?: () => void;
}

export interface RemoveGroupInTxResult {
  readonly bulkUpdated: number;
  readonly ftsUpdated: number;
  readonly indexKeysDeleted: number;
}

export interface ProjectContactMoveOptions {
  readonly fetchToken?: FenceToken;
  readonly expectedGeneration?: number;
  readonly priority?: CacheOperationPriority;
  readonly signal?: AbortSignal;
  readonly diskFullGuard?: DiskFullGuard;
  readonly now?: string;
}

export interface ProjectContactMoveResult {
  readonly ok: boolean;
  readonly skipped: boolean;
  readonly stoppedReason: StoreWriteSkipReason | null;
  readonly error?: unknown;
  readonly movedIds: readonly string[];
  readonly droppedFencedIds: readonly string[];
  readonly bulkUpdated: number;
  readonly ftsUpdated: number;
  readonly indexKeysDeleted: number;
}

export type ContactGroupMembershipAction = 'add' | 'remove';

export interface ProjectGroupMembershipOptions {
  readonly addressBookId?: string;
  readonly fetchToken?: FenceToken;
  readonly expectedGeneration?: number;
  readonly priority?: CacheOperationPriority;
  readonly signal?: AbortSignal;
  readonly diskFullGuard?: DiskFullGuard;
}

export interface ProjectGroupMembershipResult {
  readonly ok: boolean;
  readonly skipped: boolean;
  readonly stoppedReason: StoreWriteSkipReason | null;
  readonly error?: unknown;
  readonly groupId: string;
  readonly droppedByFence: boolean;
  readonly droppedFencedIds: readonly string[];
  readonly bulkUpdated: number;
  readonly ftsUpdated: number;
  readonly indexKeysDeleted: number;
}

export interface SetGroupMembersOptions {
  readonly addressBookId?: string;
  readonly fetchToken?: FenceToken;
  readonly expectedGeneration?: number;
  readonly priority?: CacheOperationPriority;
  readonly signal?: AbortSignal;
  readonly diskFullGuard?: DiskFullGuard;
}

export interface SetGroupMembersResult {
  readonly ok: boolean;
  readonly skipped: boolean;
  readonly stoppedReason: StoreWriteSkipReason | null;
  readonly error?: unknown;
  readonly groupId: string;
  readonly droppedByFence: boolean;
  readonly bulkUpdated: number;
  readonly ftsUpdated: number;
  readonly indexKeysDeleted: number;
}

export interface ReconcileObservedContactsOptions {
  readonly addressBookId?: string;
  /** When set, only removes stale un-observed rows at or before this ISO timestamp. */
  readonly onlyAtOrBeforeCachedAt?: string;
  readonly priority?: CacheOperationPriority;
  readonly expectedGeneration?: number;
  readonly signal?: AbortSignal;
  readonly diskFullGuard?: DiskFullGuard;
}

export interface ReconcileObservedContactsResult {
  readonly ok: boolean;
  readonly skipped: boolean;
  readonly stoppedReason: StoreWriteSkipReason | null;
  readonly error?: unknown;
  readonly deletedIds: readonly string[];
  readonly bulkDeleted: number;
  readonly ftsDeleted: number;
  readonly recentItemsRemoved: number;
  readonly indexKeysDeleted: number;
}

export function patchSummaryJson(
  rawSummaryJson: string,
  patch: { readonly addressBookId?: string; readonly etag?: string | null },
): string {
  const parsed = safeJsonParse<unknown>(rawSummaryJson);
  if (!isPlainRecord(parsed)) {
    return rawSummaryJson;
  }
  const next: Record<string, unknown> = { ...parsed };
  let changed = false;
  if (patch.addressBookId !== undefined && next.address_book_id !== patch.addressBookId) {
    next.address_book_id = patch.addressBookId;
    changed = true;
  }
  if (patch.etag !== undefined && patch.etag !== null && next.etag !== patch.etag) {
    next.etag = patch.etag;
    changed = true;
  }
  return changed ? JSON.stringify(next) : rawSummaryJson;
}

export function patchDetailJsonAddressBook(
  rawDetailJson: string | null,
  destinationBookId: string,
): string | null {
  if (rawDetailJson === null) {
    return null;
  }
  const parsed = safeJsonParse<unknown>(rawDetailJson);
  if (!isPlainRecord(parsed) || !isPlainRecord(parsed.card)) {
    return rawDetailJson;
  }
  if (parsed.card.address_book_id === destinationBookId) {
    return rawDetailJson;
  }
  return JSON.stringify({
    ...parsed,
    card: {
      ...parsed.card,
      address_book_id: destinationBookId,
    },
  });
}

async function resolveGroupAddressBookIdTx(
  tx: SqliteTransaction,
  groupId: string,
  explicitAddressBookId?: string | null,
): Promise<string | null> {
  const explicit = nullableText(explicitAddressBookId);
  if (explicit) {
    return explicit;
  }
  const cachedGroups = await readCachedGroupsEnvelopeTx(tx);
  if (!cachedGroups) {
    return null;
  }
  for (const [bookId, list] of Object.entries(cachedGroups)) {
    if (!Array.isArray(list)) {
      continue;
    }
    for (const group of list) {
      if (group && typeof group === 'object' && group.id === groupId) {
        return nullableText(group.address_book_id) ?? nullableText(bookId);
      }
    }
  }
  return null;
}

/**
 * Explicit post-create/edit/Undo-restore projection atomically updating both
 * `contacts_cached_items` and `contacts_search_items` (resetting `group_ids_json`
 * if `address_book_id` changed and using the returned Contact ID), invalidating
 * affected `contacts:cached:index:*` keys via escaped `LIKE`, respecting
 * pre-captured `fetchToken` / `expectedGeneration`, dropping stale responses
 * superseded by a newer sync `contact` `upsert`, and superseding older fences
 * ONLY after SQLite commit.
 */
export async function upsertContactFromDetailInStore(
  deps: ContactsProjectionsReconcileDeps,
  card: ContactDetail,
  etag: string,
  options?: UpsertContactFromDetailOptions,
): Promise<UpsertContactFromDetailResult> {
  const contactId = card.id.trim();
  const addressBookId = card.address_book_id.trim();
  if (!contactId || !addressBookId) {
    return {
      ok: true,
      skipped: true,
      stoppedReason: null,
      contactId,
      written: false,
      droppedByFence: false,
      droppedAsStale: false,
      indexKeysDeleted: 0,
    };
  }

  const { queue, fences } = deps.core;
  const expectedGeneration = options?.expectedGeneration ?? queue.captureGeneration();
  const fetchToken = options?.fetchToken ?? fences.captureFetchToken();
  const now = options?.now ?? new Date().toISOString();
  const priority: CacheOperationPriority = options?.priority ?? 'normal';

  const isFenced = () =>
    fences.isIdFenced('contacts', contactId, fetchToken) ||
    fences.isIdFenced('contacts', addressBookId, fetchToken);

  if (isFenced()) {
    return {
      ok: true,
      skipped: true,
      stoppedReason: null,
      contactId,
      written: false,
      droppedByFence: true,
      droppedAsStale: false,
      indexKeysDeleted: 0,
    };
  }

  const persisted = await persistCacheWriteSafely<UpsertContactFromDetailResult>(
    deps,
    `contacts:detail:${contactId}`,
    options?.backgroundCacheWrite,
    async (scope) => {
      const outcome = await scope.runTransaction(async (tx) => {
        if (isFenced()) {
          return {
            written: false,
            droppedByFence: true,
            droppedAsStale: false,
            indexKeysDeleted: 0,
          };
        }
        if (deps.syncState?.hasNewerSyncUpsert(contactId, fetchToken)) {
          // A sync `contact` `upsert` landed after `fetchToken` was captured.
          // Allow commit ONLY if incoming `(address_book_id, etag)` matches the
          // synced row (or, for echo-first creates / Undo restores with no local
          // row yet, matches the recorded sync echo's `(addressBookId, etag)`).
          // Drop stale earlier edits or pre-move snapshots so we never regress
          // synced data or mark stale `detail_json` fresh.
          const existingBulk = await tx.getFirst<{
            readonly address_book_id: string;
            readonly etag: string | null;
          }>('SELECT address_book_id, etag FROM contacts_cached_items WHERE contact_id = ?', [
            contactId,
          ]);
          const incomingEtag = nullableText(etag) ?? nullableText(card.etag);
          const matchesSyncedVersion =
            incomingEtag !== null &&
            (existingBulk !== null
              ? existingBulk.address_book_id === addressBookId && existingBulk.etag === incomingEtag
              : deps.syncState.matchesLatestSyncUpsert(contactId, addressBookId, incomingEtag));
          if (!matchesSyncedVersion) {
            return {
              written: false,
              droppedByFence: false,
              droppedAsStale: true,
              indexKeysDeleted: 0,
            };
          }
        }
        const { previousAddressBookId } = await upsertContactDetailInTx(tx, card, etag, {
          now,
          ...(options?.groupIds !== undefined ? { groupIds: options.groupIds } : {}),
        });
        const affectedBooks =
          previousAddressBookId && previousAddressBookId !== addressBookId
            ? [addressBookId, previousAddressBookId]
            : [addressBookId];
        const indexKeysDeleted = await deleteAffectedCachedIndexKeysTx(tx, {
          includeAll: true,
          addressBookIds: affectedBooks,
          onIndexInvalidated: deps.indexInvalidation?.bump,
        });
        return {
          written: true,
          droppedByFence: false,
          droppedAsStale: false,
          indexKeysDeleted,
        };
      });

      if (!outcome.ok) {
        return {
          ok: false,
          skipped: true,
          stoppedReason: outcome.reason,
          ...(outcome.error !== undefined ? { error: outcome.error } : {}),
          contactId,
          written: false,
          droppedByFence: false,
          droppedAsStale: false,
          indexKeysDeleted: 0,
        };
      }
      if (!outcome.value.written) {
        return {
          ok: true,
          skipped: true,
          stoppedReason: null,
          contactId,
          written: false,
          droppedByFence: outcome.value.droppedByFence,
          droppedAsStale: outcome.value.droppedAsStale,
          indexKeysDeleted: 0,
        };
      }

      // Supersede older tombstone fences ONLY after SQLite commit succeeds.
      fences.supersedeId('contacts', contactId, fetchToken);
      return {
        ok: true,
        skipped: false,
        stoppedReason: null,
        contactId,
        written: true,
        droppedByFence: false,
        droppedAsStale: false,
        indexKeysDeleted: outcome.value.indexKeysDeleted,
      };
    },
    {
      expectedGeneration,
      priority,
      signal: options?.signal,
      diskFullGuard: options?.diskFullGuard,
      useFtsLane: true,
    },
  );

  if (persisted.kind === 'scheduled') {
    return {
      ok: true,
      skipped: false,
      stoppedReason: null,
      contactId,
      written: false,
      droppedByFence: false,
      droppedAsStale: false,
      indexKeysDeleted: 0,
    };
  }
  if (persisted.kind === 'error') {
    return {
      ok: false,
      skipped: false,
      stoppedReason: null,
      error: persisted.error,
      contactId,
      written: false,
      droppedByFence: false,
      droppedAsStale: false,
      indexKeysDeleted: 0,
    };
  }
  if (!persisted.outcome.ok) {
    return {
      ok: false,
      skipped: true,
      stoppedReason: persisted.outcome.reason,
      ...(persisted.outcome.error !== undefined ? { error: persisted.outcome.error } : {}),
      contactId,
      written: false,
      droppedByFence: false,
      droppedAsStale: false,
      indexKeysDeleted: 0,
    };
  }
  return persisted.outcome.value;
}

/**
 * Atomically evicts Contacts (`evictContacts`): synchronously fences IDs,
 * cascades `recent_opened_items` BEFORE deleting `contacts_cached_items` and
 * `contacts_search_items`, and drops affected `contacts:cached:index:*` keys
 * (falling back to dropping all cached indexes when no local row reveals the book).
 */
export async function evictContactsInStore(
  deps: ContactsProjectionsReconcileDeps,
  contactIds: readonly string[],
  options?: EvictContactsOptions,
): Promise<EvictContactsResult> {
  const cleanIds = dedupeIds(contactIds);
  if (cleanIds.length === 0) {
    return {
      ok: true,
      skipped: false,
      stoppedReason: null,
      deletedIds: [],
      bulkDeleted: 0,
      ftsDeleted: 0,
      recentItemsRemoved: 0,
      indexKeysDeleted: 0,
    };
  }

  const { queue, fences } = deps.core;
  const expectedGeneration = options?.expectedGeneration ?? queue.captureGeneration();
  const priority: CacheOperationPriority = options?.priority ?? 'normal';
  const shouldFence = options?.fence !== false;

  // Fence and bump index invalidation synchronously before queueing so concurrent
  // in-flight fetches or index requests cannot resurrect evicted Contacts or stale counts.
  const fenceEpoch = shouldFence ? fences.fenceIds('contacts', cleanIds) : undefined;
  deps.indexInvalidation?.bump();

  const persisted = await persistCacheWriteSafely(
    deps,
    'contacts:evict',
    false,
    (scope) =>
      scope.runTransaction((tx) =>
        evictContactsInTx(tx, {
          contactIds: cleanIds,
          fences,
          ...(fenceEpoch !== undefined ? { fenceEpoch } : {}),
          onIndexInvalidated: deps.indexInvalidation?.bump,
        }),
      ),
    {
      expectedGeneration,
      priority,
      signal: options?.signal,
      diskFullGuard: options?.diskFullGuard,
      useFtsLane: true,
    },
  );

  if (persisted.kind === 'error') {
    return {
      ok: false,
      skipped: false,
      stoppedReason: null,
      error: persisted.error,
      deletedIds: [],
      bulkDeleted: 0,
      ftsDeleted: 0,
      recentItemsRemoved: 0,
      indexKeysDeleted: 0,
    };
  }
  if (persisted.kind !== 'completed') {
    return {
      ok: true,
      skipped: false,
      stoppedReason: null,
      deletedIds: [],
      bulkDeleted: 0,
      ftsDeleted: 0,
      recentItemsRemoved: 0,
      indexKeysDeleted: 0,
    };
  }
  if (!persisted.outcome.ok) {
    return {
      ok: false,
      skipped: true,
      stoppedReason: persisted.outcome.reason,
      ...(persisted.outcome.error !== undefined ? { error: persisted.outcome.error } : {}),
      deletedIds: [],
      bulkDeleted: 0,
      ftsDeleted: 0,
      recentItemsRemoved: 0,
      indexKeysDeleted: 0,
    };
  }
  if (!persisted.outcome.value.ok) {
    return {
      ok: false,
      skipped: true,
      stoppedReason: persisted.outcome.value.reason,
      ...(persisted.outcome.value.error !== undefined
        ? { error: persisted.outcome.value.error }
        : {}),
      deletedIds: [],
      bulkDeleted: 0,
      ftsDeleted: 0,
      recentItemsRemoved: 0,
      indexKeysDeleted: 0,
    };
  }
  const value = persisted.outcome.value.value;
  return {
    ok: true,
    skipped: false,
    stoppedReason: null,
    deletedIds: value.deletedIds,
    bulkDeleted: value.bulkDeleted,
    ftsDeleted: value.ftsDeleted,
    recentItemsRemoved: value.recentItemsRemoved,
    indexKeysDeleted: value.indexKeysDeleted,
  };
}

/**
 * Atomically evicts an entire Address Book inside an open SQLite transaction:
 * - Fences ONLY `bookId` (`O(1)` — NEVER child Contact IDs, preventing
 *   2,048-entry fence-table overflow).
 * - Cascades `recent_opened_items` across `contacts_cached_items UNION
 *   contacts_search_items` BEFORE deleting bulk + FTS5 rows.
 * - Deletes all rows for `bookId` from `contacts_cached_items` and
 *   `contacts_search_items`.
 * - Prunes `bookId` from cached Address Books and cached Contact Groups in
 *   `cache_values`.
 * - Drops `contacts:cached:index:<bookId>:*` and `contacts:cached:index:all:*`
 *   via escaped `LIKE`.
 */
export async function evictAddressBookInTx(
  tx: SqliteTransaction,
  options: EvictAddressBookInTxOptions,
): Promise<EvictAddressBookInTxResult> {
  const cleanBookId = options.bookId.trim();
  if (!cleanBookId) {
    return { bulkDeleted: 0, ftsDeleted: 0, recentItemsRemoved: 0, indexKeysDeleted: 0 };
  }

  if (
    options.shouldFenceBook !== false &&
    options.fenceEpoch !== undefined &&
    options.fenceEpoch > 0
  ) {
    options.fences.fenceId('contacts', cleanBookId, { atEpoch: options.fenceEpoch });
  }

  const now = options.now ?? new Date().toISOString();

  // Cascade recent_opened_items BEFORE deleting bulk + FTS5 rows using bulk UNION FTS5.
  const rec = await tx.run(
    `DELETE FROM recent_opened_items
     WHERE pillar = 'contacts'
       AND item_id IN (
         SELECT contact_id FROM contacts_cached_items WHERE address_book_id = ?
         UNION
         SELECT contact_id FROM contacts_search_items WHERE address_book_id = ?
       )`,
    [cleanBookId, cleanBookId],
  );
  const recentItemsRemoved = rec.changes;

  const delBulk = await tx.run('DELETE FROM contacts_cached_items WHERE address_book_id = ?', [
    cleanBookId,
  ]);
  const delFts = await tx.run('DELETE FROM contacts_search_items WHERE address_book_id = ?', [
    cleanBookId,
  ]);

  // Prune bookId from cached Address Books (if cached).
  const cachedBooks = await readCachedAddressBooksEnvelopeTx(tx);
  if (cachedBooks !== null) {
    const filteredBooks: AddressBook[] = [];
    let booksChanged = false;
    for (const book of cachedBooks) {
      if (!book || typeof book !== 'object' || typeof book.id !== 'string') {
        booksChanged = true;
        continue;
      }
      if (book.id === cleanBookId) {
        booksChanged = true;
        continue;
      }
      filteredBooks.push(book);
    }
    if (booksChanged) {
      await writeCacheValueEnvelopeTx(tx, CONTACTS_CACHED_ADDRESS_BOOKS_KEY, filteredBooks, {
        now,
      });
    }
  }

  // Prune bookId from cached Contact Groups (if cached).
  const cachedGroups = await readCachedGroupsEnvelopeTx(tx);
  if (cachedGroups !== null) {
    const nextGroups: Record<string, GroupSummary[]> = {};
    let groupsChanged = false;
    for (const [entryBookId, list] of Object.entries(cachedGroups)) {
      if (entryBookId === cleanBookId) {
        groupsChanged = true;
        continue;
      }
      if (!Array.isArray(list)) {
        groupsChanged = true;
        continue;
      }
      const kept = list.filter(
        (g) => g && typeof g === 'object' && g.address_book_id !== cleanBookId,
      );
      if (kept.length !== list.length) {
        groupsChanged = true;
      }
      nextGroups[entryBookId] = kept;
    }
    if (groupsChanged) {
      await writeCacheValueEnvelopeTx(tx, CONTACTS_CACHED_GROUPS_KEY, nextGroups, { now });
    }
  }

  const indexKeysDeleted = await deleteAffectedCachedIndexKeysTx(tx, {
    includeAll: true,
    addressBookIds: [cleanBookId],
    onIndexInvalidated: options.onIndexInvalidated,
  });

  return {
    bulkDeleted: delBulk.changes,
    ftsDeleted: delFts.changes,
    recentItemsRemoved,
    indexKeysDeleted,
  };
}

/**
 * Interactive Address Book eviction (`evictAddressBook`): executes atomically
 * under `StoreWriteQueue` with `useFtsLane: true` and `O(1)` book-only fencing.
 */
export async function evictAddressBookInStore(
  deps: ContactsProjectionsReconcileDeps,
  bookId: string,
  options?: EvictAddressBookOptions,
): Promise<EvictAddressBookResult> {
  const cleanBookId = bookId.trim();
  if (!cleanBookId) {
    return {
      ok: true,
      skipped: false,
      stoppedReason: null,
      bookId: '',
      bulkDeleted: 0,
      ftsDeleted: 0,
      recentItemsRemoved: 0,
      indexKeysDeleted: 0,
    };
  }

  const { queue, fences } = deps.core;
  const expectedGeneration = options?.expectedGeneration ?? queue.captureGeneration();
  const priority: CacheOperationPriority = options?.priority ?? 'normal';
  const shouldFence = options?.fence !== false;
  const now = options?.now ?? new Date().toISOString();

  // O(1) book-only synchronous fence + index invalidation bump before queueing.
  const fenceEpoch = shouldFence ? fences.fenceId('contacts', cleanBookId) : undefined;
  deps.indexInvalidation?.bump();

  const persisted = await persistCacheWriteSafely(
    deps,
    'contacts:evict',
    false,
    (scope) =>
      scope.runTransaction((tx) =>
        evictAddressBookInTx(tx, {
          bookId: cleanBookId,
          fences,
          ...(fenceEpoch !== undefined ? { fenceEpoch } : {}),
          shouldFenceBook: shouldFence,
          now,
          onIndexInvalidated: deps.indexInvalidation?.bump,
        }),
      ),
    {
      expectedGeneration,
      priority,
      signal: options?.signal,
      diskFullGuard: options?.diskFullGuard,
      useFtsLane: true,
    },
  );

  if (persisted.kind === 'error') {
    return {
      ok: false,
      skipped: false,
      stoppedReason: null,
      error: persisted.error,
      bookId: cleanBookId,
      bulkDeleted: 0,
      ftsDeleted: 0,
      recentItemsRemoved: 0,
      indexKeysDeleted: 0,
    };
  }
  if (persisted.kind !== 'completed') {
    return {
      ok: true,
      skipped: false,
      stoppedReason: null,
      bookId: cleanBookId,
      bulkDeleted: 0,
      ftsDeleted: 0,
      recentItemsRemoved: 0,
      indexKeysDeleted: 0,
    };
  }
  if (!persisted.outcome.ok) {
    return {
      ok: false,
      skipped: true,
      stoppedReason: persisted.outcome.reason,
      ...(persisted.outcome.error !== undefined ? { error: persisted.outcome.error } : {}),
      bookId: cleanBookId,
      bulkDeleted: 0,
      ftsDeleted: 0,
      recentItemsRemoved: 0,
      indexKeysDeleted: 0,
    };
  }
  if (!persisted.outcome.value.ok) {
    return {
      ok: false,
      skipped: true,
      stoppedReason: persisted.outcome.value.reason,
      ...(persisted.outcome.value.error !== undefined
        ? { error: persisted.outcome.value.error }
        : {}),
      bookId: cleanBookId,
      bulkDeleted: 0,
      ftsDeleted: 0,
      recentItemsRemoved: 0,
      indexKeysDeleted: 0,
    };
  }
  const value = persisted.outcome.value.value;
  return {
    ok: true,
    skipped: false,
    stoppedReason: null,
    bookId: cleanBookId,
    bulkDeleted: value.bulkDeleted,
    ftsDeleted: value.ftsDeleted,
    recentItemsRemoved: value.recentItemsRemoved,
    indexKeysDeleted: value.indexKeysDeleted,
  };
}

/**
 * Atomically removes a Contact Group inside an open SQLite transaction:
 * - Fences `groupId` (when enabled).
 * - Strips `groupId` from `group_ids_json` in BOTH `contacts_cached_items` and
 *   `contacts_search_items`.
 * - Prunes `groupId` from cached Contact Groups in `cache_values`.
 * - Drops `contacts:cached:index:*:*:<groupId>` via escaped `LIKE`.
 */
export async function removeGroupInTx(
  tx: SqliteTransaction,
  options: RemoveGroupInTxOptions,
): Promise<RemoveGroupInTxResult> {
  const cleanGroupId = options.groupId.trim();
  if (!cleanGroupId) {
    return { bulkUpdated: 0, ftsUpdated: 0, indexKeysDeleted: 0 };
  }

  if (
    options.shouldFenceGroup !== false &&
    options.fenceEpoch !== undefined &&
    options.fenceEpoch > 0
  ) {
    options.fences.fenceId('contacts', cleanGroupId, { atEpoch: options.fenceEpoch });
  }

  const now = options.now ?? new Date().toISOString();

  // Strip groupId from contacts_cached_items.
  const bulkRows = await tx.getAll<{
    readonly contact_id: string;
    readonly group_ids_json: string;
  }>(
    `SELECT contact_id, group_ids_json
     FROM contacts_cached_items
     WHERE json_valid(group_ids_json)
       AND EXISTS (SELECT 1 FROM json_each(group_ids_json) WHERE json_each.value = ?)`,
    [cleanGroupId],
  );
  let bulkUpdated = 0;
  for (const row of bulkRows) {
    const nextGroups = dedupeIds(
      parseJsonStringArray(row.group_ids_json).filter((id) => id !== cleanGroupId),
    );
    await tx.run('UPDATE contacts_cached_items SET group_ids_json = ? WHERE contact_id = ?', [
      JSON.stringify(nextGroups),
      row.contact_id,
    ]);
    bulkUpdated += 1;
  }

  // Strip groupId from contacts_search_items.
  const ftsRows = await tx.getAll<{
    readonly contact_id: string;
    readonly group_ids_json: string;
  }>(
    `SELECT contact_id, group_ids_json
     FROM contacts_search_items
     WHERE json_valid(group_ids_json)
       AND EXISTS (SELECT 1 FROM json_each(group_ids_json) WHERE json_each.value = ?)`,
    [cleanGroupId],
  );
  let ftsUpdated = 0;
  for (const row of ftsRows) {
    const nextGroups = dedupeIds(
      parseJsonStringArray(row.group_ids_json).filter((id) => id !== cleanGroupId),
    );
    await tx.run('UPDATE contacts_search_items SET group_ids_json = ? WHERE contact_id = ?', [
      JSON.stringify(nextGroups),
      row.contact_id,
    ]);
    ftsUpdated += 1;
  }

  // Prune groupId from cached Contact Groups in cache_values (if cached).
  const cachedGroups = await readCachedGroupsEnvelopeTx(tx);
  if (cachedGroups !== null) {
    const nextGroups: Record<string, GroupSummary[]> = {};
    let groupsChanged = false;
    for (const [bookId, list] of Object.entries(cachedGroups)) {
      if (!Array.isArray(list)) {
        groupsChanged = true;
        continue;
      }
      const kept = list.filter((g) => g && typeof g === 'object' && g.id !== cleanGroupId);
      if (kept.length !== list.length) {
        groupsChanged = true;
      }
      nextGroups[bookId] = kept;
    }
    if (groupsChanged) {
      await writeCacheValueEnvelopeTx(tx, CONTACTS_CACHED_GROUPS_KEY, nextGroups, { now });
    }
  }

  const indexKeysDeleted = await deleteAffectedCachedIndexKeysTx(tx, {
    groupIds: [cleanGroupId],
    onIndexInvalidated: options.onIndexInvalidated,
  });

  return { bulkUpdated, ftsUpdated, indexKeysDeleted };
}

/**
 * Interactive Contact Group removal (`removeGroup`): executes atomically under
 * `StoreWriteQueue` with `useFtsLane: true`.
 */
export async function removeGroupInStore(
  deps: ContactsProjectionsReconcileDeps,
  groupId: string,
  options?: RemoveContactGroupOptions,
): Promise<RemoveContactGroupResult> {
  const cleanGroupId = groupId.trim();
  if (!cleanGroupId) {
    return {
      ok: true,
      skipped: false,
      stoppedReason: null,
      groupId: '',
      bulkUpdated: 0,
      ftsUpdated: 0,
      indexKeysDeleted: 0,
    };
  }

  const { queue, fences } = deps.core;
  const expectedGeneration = options?.expectedGeneration ?? queue.captureGeneration();
  const priority: CacheOperationPriority = options?.priority ?? 'normal';
  const shouldFence = options?.fence !== false;
  const now = options?.now ?? new Date().toISOString();

  const fenceEpoch = shouldFence ? fences.fenceId('contacts', cleanGroupId) : undefined;
  deps.indexInvalidation?.bump();

  const persisted = await persistCacheWriteSafely(
    deps,
    'contacts:groups',
    false,
    (scope) =>
      scope.runTransaction((tx) =>
        removeGroupInTx(tx, {
          groupId: cleanGroupId,
          fences,
          ...(fenceEpoch !== undefined ? { fenceEpoch } : {}),
          shouldFenceGroup: shouldFence,
          now,
          onIndexInvalidated: deps.indexInvalidation?.bump,
        }),
      ),
    {
      expectedGeneration,
      priority,
      signal: options?.signal,
      diskFullGuard: options?.diskFullGuard,
      useFtsLane: true,
    },
  );

  if (persisted.kind === 'error') {
    return {
      ok: false,
      skipped: false,
      stoppedReason: null,
      error: persisted.error,
      groupId: cleanGroupId,
      bulkUpdated: 0,
      ftsUpdated: 0,
      indexKeysDeleted: 0,
    };
  }
  if (persisted.kind !== 'completed') {
    return {
      ok: true,
      skipped: false,
      stoppedReason: null,
      groupId: cleanGroupId,
      bulkUpdated: 0,
      ftsUpdated: 0,
      indexKeysDeleted: 0,
    };
  }
  if (!persisted.outcome.ok) {
    return {
      ok: false,
      skipped: true,
      stoppedReason: persisted.outcome.reason,
      ...(persisted.outcome.error !== undefined ? { error: persisted.outcome.error } : {}),
      groupId: cleanGroupId,
      bulkUpdated: 0,
      ftsUpdated: 0,
      indexKeysDeleted: 0,
    };
  }
  if (!persisted.outcome.value.ok) {
    return {
      ok: false,
      skipped: true,
      stoppedReason: persisted.outcome.value.reason,
      ...(persisted.outcome.value.error !== undefined
        ? { error: persisted.outcome.value.error }
        : {}),
      groupId: cleanGroupId,
      bulkUpdated: 0,
      ftsUpdated: 0,
      indexKeysDeleted: 0,
    };
  }
  const value = persisted.outcome.value.value;
  return {
    ok: true,
    skipped: false,
    stoppedReason: null,
    groupId: cleanGroupId,
    bulkUpdated: value.bulkUpdated,
    ftsUpdated: value.ftsUpdated,
    indexKeysDeleted: value.indexKeysDeleted,
  };
}

/**
 * Atomically projects interactive single/bulk Contact moves across BOTH
 * `contacts_cached_items` (column + `summary_json` + `detail_json.card` if
 * present) and `contacts_search_items`, resetting `group_ids_json = '[]'` and
 * dropping affected `contacts:cached:index:*` keys while respecting pre-captured
 * `fetchToken` (checking each `contactId` and `destinationBookId`) and
 * `expectedGeneration`.
 */
export async function projectContactMoveInStore(
  deps: ContactsProjectionsReconcileDeps,
  contactIds: readonly string[],
  destinationBookId: string,
  options?: ProjectContactMoveOptions,
): Promise<ProjectContactMoveResult> {
  const destBookId = destinationBookId.trim();
  const cleanIds = dedupeIds(contactIds);
  if (!destBookId || cleanIds.length === 0) {
    return {
      ok: true,
      skipped: false,
      stoppedReason: null,
      movedIds: [],
      droppedFencedIds: [],
      bulkUpdated: 0,
      ftsUpdated: 0,
      indexKeysDeleted: 0,
    };
  }

  const { queue, fences } = deps.core;
  const expectedGeneration = options?.expectedGeneration ?? queue.captureGeneration();
  const fetchToken = options?.fetchToken ?? fences.captureFetchToken();
  const priority: CacheOperationPriority = options?.priority ?? 'normal';
  const movedAtIso = options?.now ?? new Date().toISOString();

  if (fences.isIdFenced('contacts', destBookId, fetchToken)) {
    return {
      ok: true,
      skipped: true,
      stoppedReason: null,
      movedIds: [],
      droppedFencedIds: cleanIds,
      bulkUpdated: 0,
      ftsUpdated: 0,
      indexKeysDeleted: 0,
    };
  }

  const persisted = await persistCacheWriteSafely(
    deps,
    'contacts:move',
    false,
    (scope) =>
      scope.runTransaction(async (tx) => {
        if (fences.isIdFenced('contacts', destBookId, fetchToken)) {
          return {
            skipped: true,
            movedIds: [] as string[],
            droppedFencedIds: [...cleanIds],
            bulkUpdated: 0,
            ftsUpdated: 0,
            indexKeysDeleted: 0,
          };
        }

        const movedIds: string[] = [];
        const droppedFencedIds: string[] = [];
        const affectedBookIds = new Set<string>([destBookId]);
        let hadUnfoundUnfencedContact = false;
        let bulkUpdated = 0;
        let ftsUpdated = 0;

        for (const contactId of cleanIds) {
          if (fences.isIdFenced('contacts', contactId, fetchToken)) {
            droppedFencedIds.push(contactId);
            continue;
          }

          const bulkRow = await tx.getFirst<{
            readonly address_book_id: string;
            readonly summary_json: string;
            readonly detail_json: string | null;
          }>(
            `SELECT address_book_id, summary_json, detail_json
             FROM contacts_cached_items
             WHERE contact_id = ?`,
            [contactId],
          );
          const ftsRow = await tx.getFirst<{ readonly address_book_id: string }>(
            'SELECT address_book_id FROM contacts_search_items WHERE contact_id = ?',
            [contactId],
          );

          if (bulkRow) {
            if (bulkRow.address_book_id.trim()) {
              affectedBookIds.add(bulkRow.address_book_id.trim());
            }
            const nextSummaryJson = patchSummaryJson(bulkRow.summary_json, {
              addressBookId: destBookId,
            });
            const nextDetailJson = patchDetailJsonAddressBook(bulkRow.detail_json, destBookId);
            await tx.run(
              `UPDATE contacts_cached_items
               SET address_book_id = ?,
                   group_ids_json = '[]',
                   summary_json = ?,
                   detail_json = ?
               WHERE contact_id = ?`,
              [destBookId, nextSummaryJson, nextDetailJson, contactId],
            );
            bulkUpdated += 1;
          }

          if (ftsRow) {
            if (ftsRow.address_book_id.trim()) {
              affectedBookIds.add(ftsRow.address_book_id.trim());
            }
            await tx.run(
              `UPDATE contacts_search_items
               SET address_book_id = ?,
                   group_ids_json = '[]'
               WHERE contact_id = ?`,
              [destBookId, contactId],
            );
            ftsUpdated += 1;
          }

          if (bulkRow || ftsRow) {
            movedIds.push(contactId);
          } else {
            hadUnfoundUnfencedContact = true;
          }
        }

        const hasUnfencedWork = movedIds.length > 0 || hadUnfoundUnfencedContact;
        let indexKeysDeleted = 0;
        if (hasUnfencedWork) {
          indexKeysDeleted = await deleteAffectedCachedIndexKeysTx(
            tx,
            hadUnfoundUnfencedContact
              ? { dropAllIndexes: true, onIndexInvalidated: deps.indexInvalidation?.bump }
              : {
                  includeAll: true,
                  addressBookIds: [...affectedBookIds],
                  onIndexInvalidated: deps.indexInvalidation?.bump,
                },
          );
        }

        return {
          skipped: !hasUnfencedWork && droppedFencedIds.length > 0,
          movedIds,
          droppedFencedIds,
          bulkUpdated,
          ftsUpdated,
          indexKeysDeleted,
        };
      }),
    {
      expectedGeneration,
      priority,
      signal: options?.signal,
      diskFullGuard: options?.diskFullGuard,
      useFtsLane: true,
    },
  );

  if (persisted.kind === 'error') {
    return {
      ok: false,
      skipped: false,
      stoppedReason: null,
      error: persisted.error,
      movedIds: [],
      droppedFencedIds: [],
      bulkUpdated: 0,
      ftsUpdated: 0,
      indexKeysDeleted: 0,
    };
  }
  if (persisted.kind !== 'completed') {
    return {
      ok: true,
      skipped: false,
      stoppedReason: null,
      movedIds: [],
      droppedFencedIds: [],
      bulkUpdated: 0,
      ftsUpdated: 0,
      indexKeysDeleted: 0,
    };
  }
  if (!persisted.outcome.ok) {
    return {
      ok: false,
      skipped: true,
      stoppedReason: persisted.outcome.reason,
      ...(persisted.outcome.error !== undefined ? { error: persisted.outcome.error } : {}),
      movedIds: [],
      droppedFencedIds: [],
      bulkUpdated: 0,
      ftsUpdated: 0,
      indexKeysDeleted: 0,
    };
  }
  if (!persisted.outcome.value.ok) {
    return {
      ok: false,
      skipped: true,
      stoppedReason: persisted.outcome.value.reason,
      ...(persisted.outcome.value.error !== undefined
        ? { error: persisted.outcome.value.error }
        : {}),
      movedIds: [],
      droppedFencedIds: [],
      bulkUpdated: 0,
      ftsUpdated: 0,
      indexKeysDeleted: 0,
    };
  }
  const value = persisted.outcome.value.value;
  for (const movedId of value.movedIds) {
    deps.syncState?.recordMoved(movedId, movedAtIso);
  }
  return {
    ok: true,
    skipped: value.skipped,
    stoppedReason: null,
    movedIds: value.movedIds,
    droppedFencedIds: value.droppedFencedIds,
    bulkUpdated: value.bulkUpdated,
    ftsUpdated: value.ftsUpdated,
    indexKeysDeleted: value.indexKeysDeleted,
  };
}

/**
 * Atomically adds or removes `groupId` in `group_ids_json` across BOTH
 * `contacts_cached_items` and `contacts_search_items` and drops affected group
 * index keys, respecting pre-captured `fetchToken` (checking `groupId`, each
 * `contactId`, and each contact's `address_book_id`) and `expectedGeneration`.
 */
export async function projectGroupMembershipInStore(
  deps: ContactsProjectionsReconcileDeps,
  groupId: string,
  contactIds: readonly string[],
  action: ContactGroupMembershipAction,
  options?: ProjectGroupMembershipOptions,
): Promise<ProjectGroupMembershipResult> {
  const cleanGroupId = groupId.trim();
  const cleanIds = dedupeIds(contactIds);
  if (!cleanGroupId || cleanIds.length === 0) {
    return {
      ok: true,
      skipped: false,
      stoppedReason: null,
      groupId: cleanGroupId,
      droppedByFence: false,
      droppedFencedIds: [],
      bulkUpdated: 0,
      ftsUpdated: 0,
      indexKeysDeleted: 0,
    };
  }

  const { queue, fences } = deps.core;
  const expectedGeneration = options?.expectedGeneration ?? queue.captureGeneration();
  const fetchToken = options?.fetchToken ?? fences.captureFetchToken();
  const priority: CacheOperationPriority = options?.priority ?? 'normal';

  if (fences.isIdFenced('contacts', cleanGroupId, fetchToken)) {
    return {
      ok: true,
      skipped: true,
      stoppedReason: null,
      groupId: cleanGroupId,
      droppedByFence: true,
      droppedFencedIds: cleanIds,
      bulkUpdated: 0,
      ftsUpdated: 0,
      indexKeysDeleted: 0,
    };
  }

  // Record a monotonic mutation epoch synchronously before queueing so concurrent
  // background group-membership hydration captured earlier cannot undo this edit.
  deps.syncState?.recordGroupMembershipMutation(cleanGroupId, fences.captureFetchToken());

  const persisted = await persistCacheWriteSafely(
    deps,
    'contacts:group-membership',
    false,
    (scope) =>
      scope.runTransaction(async (tx) => {
        if (fences.isIdFenced('contacts', cleanGroupId, fetchToken)) {
          return {
            droppedByFence: true,
            droppedFencedIds: [...cleanIds],
            bulkUpdated: 0,
            ftsUpdated: 0,
            indexKeysDeleted: 0,
          };
        }

        const groupBookId =
          action === 'add'
            ? await resolveGroupAddressBookIdTx(tx, cleanGroupId, options?.addressBookId)
            : null;
        if (groupBookId !== null && fences.isIdFenced('contacts', groupBookId, fetchToken)) {
          return {
            droppedByFence: true,
            droppedFencedIds: [...cleanIds],
            bulkUpdated: 0,
            ftsUpdated: 0,
            indexKeysDeleted: 0,
          };
        }

        const droppedFencedIds: string[] = [];
        let unfencedCount = 0;
        let bulkUpdated = 0;
        let ftsUpdated = 0;

        for (const contactId of cleanIds) {
          if (fences.isIdFenced('contacts', contactId, fetchToken)) {
            droppedFencedIds.push(contactId);
            continue;
          }

          const bulkRow = await tx.getFirst<{
            readonly address_book_id: string;
            readonly group_ids_json: string;
          }>(
            'SELECT address_book_id, group_ids_json FROM contacts_cached_items WHERE contact_id = ?',
            [contactId],
          );
          const ftsRow = await tx.getFirst<{
            readonly address_book_id: string;
            readonly group_ids_json: string;
          }>(
            'SELECT address_book_id, group_ids_json FROM contacts_search_items WHERE contact_id = ?',
            [contactId],
          );

          const bookId = bulkRow?.address_book_id ?? ftsRow?.address_book_id ?? null;
          if (bookId && fences.isIdFenced('contacts', bookId, fetchToken)) {
            droppedFencedIds.push(contactId);
            continue;
          }
          if (
            action === 'add' &&
            groupBookId !== null &&
            bookId !== null &&
            bookId !== groupBookId
          ) {
            // Contact moved to another Address Book: never attach a group from its old book.
            continue;
          }

          unfencedCount += 1;

          if (bulkRow) {
            if (
              action === 'add' &&
              groupBookId !== null &&
              bulkRow.address_book_id !== groupBookId
            ) {
              // Contact moved to another Address Book: never attach a group from its old book.
            } else {
              const current = parseJsonStringArray(bulkRow.group_ids_json);
              const hasGroup = current.includes(cleanGroupId);
              const next =
                action === 'add'
                  ? hasGroup
                    ? current
                    : dedupeIds([...current, cleanGroupId])
                  : hasGroup
                    ? current.filter((id) => id !== cleanGroupId)
                    : current;
              if (next !== current) {
                await tx.run(
                  'UPDATE contacts_cached_items SET group_ids_json = ? WHERE contact_id = ?',
                  [JSON.stringify(next), contactId],
                );
                bulkUpdated += 1;
              }
            }
          }

          if (ftsRow) {
            if (
              action === 'add' &&
              groupBookId !== null &&
              ftsRow.address_book_id !== groupBookId
            ) {
              // Contact moved to another Address Book: never attach a group from its old book.
            } else {
              const current = parseJsonStringArray(ftsRow.group_ids_json);
              const hasGroup = current.includes(cleanGroupId);
              const next =
                action === 'add'
                  ? hasGroup
                    ? current
                    : dedupeIds([...current, cleanGroupId])
                  : hasGroup
                    ? current.filter((id) => id !== cleanGroupId)
                    : current;
              if (next !== current) {
                await tx.run(
                  'UPDATE contacts_search_items SET group_ids_json = ? WHERE contact_id = ?',
                  [JSON.stringify(next), contactId],
                );
                ftsUpdated += 1;
              }
            }
          }
        }

        const indexKeysDeleted =
          unfencedCount > 0
            ? await deleteAffectedCachedIndexKeysTx(tx, {
                groupIds: [cleanGroupId],
                onIndexInvalidated: deps.indexInvalidation?.bump,
              })
            : 0;

        return {
          droppedByFence: unfencedCount === 0 && droppedFencedIds.length > 0,
          droppedFencedIds,
          bulkUpdated,
          ftsUpdated,
          indexKeysDeleted,
        };
      }),
    {
      expectedGeneration,
      priority,
      signal: options?.signal,
      diskFullGuard: options?.diskFullGuard,
      useFtsLane: true,
    },
  );

  if (persisted.kind === 'error') {
    return {
      ok: false,
      skipped: false,
      stoppedReason: null,
      error: persisted.error,
      groupId: cleanGroupId,
      droppedByFence: false,
      droppedFencedIds: [],
      bulkUpdated: 0,
      ftsUpdated: 0,
      indexKeysDeleted: 0,
    };
  }
  if (persisted.kind !== 'completed') {
    return {
      ok: true,
      skipped: false,
      stoppedReason: null,
      groupId: cleanGroupId,
      droppedByFence: false,
      droppedFencedIds: [],
      bulkUpdated: 0,
      ftsUpdated: 0,
      indexKeysDeleted: 0,
    };
  }
  if (!persisted.outcome.ok) {
    return {
      ok: false,
      skipped: true,
      stoppedReason: persisted.outcome.reason,
      ...(persisted.outcome.error !== undefined ? { error: persisted.outcome.error } : {}),
      groupId: cleanGroupId,
      droppedByFence: false,
      droppedFencedIds: [],
      bulkUpdated: 0,
      ftsUpdated: 0,
      indexKeysDeleted: 0,
    };
  }
  if (!persisted.outcome.value.ok) {
    return {
      ok: false,
      skipped: true,
      stoppedReason: persisted.outcome.value.reason,
      ...(persisted.outcome.value.error !== undefined
        ? { error: persisted.outcome.value.error }
        : {}),
      groupId: cleanGroupId,
      droppedByFence: false,
      droppedFencedIds: [],
      bulkUpdated: 0,
      ftsUpdated: 0,
      indexKeysDeleted: 0,
    };
  }
  const value = persisted.outcome.value.value;
  return {
    ok: true,
    skipped: value.droppedByFence,
    stoppedReason: null,
    groupId: cleanGroupId,
    droppedByFence: value.droppedByFence,
    droppedFencedIds: value.droppedFencedIds,
    bulkUpdated: value.bulkUpdated,
    ftsUpdated: value.ftsUpdated,
    indexKeysDeleted: value.indexKeysDeleted,
  };
}

/**
 * Atomically reconciles `groupId` membership across BOTH `contacts_cached_items`
 * and `contacts_search_items` (optionally scoped to `addressBookId`), skipping
 * if `groupId` or `addressBookId` is fenced (and respecting `expectedGeneration`).
 */
export async function setGroupMembersInStore(
  deps: ContactsProjectionsReconcileDeps,
  groupId: string,
  memberContactIds: readonly string[],
  options?: SetGroupMembersOptions,
): Promise<SetGroupMembersResult> {
  const cleanGroupId = groupId.trim();
  if (!cleanGroupId) {
    return {
      ok: true,
      skipped: false,
      stoppedReason: null,
      groupId: '',
      droppedByFence: false,
      bulkUpdated: 0,
      ftsUpdated: 0,
      indexKeysDeleted: 0,
    };
  }

  const cleanBookId = nullableText(options?.addressBookId);
  const memberSet = new Set(dedupeIds(memberContactIds));
  const { queue, fences } = deps.core;
  const expectedGeneration = options?.expectedGeneration ?? queue.captureGeneration();
  const fetchToken = options?.fetchToken ?? fences.captureFetchToken();
  const priority: CacheOperationPriority = options?.priority ?? 'background';

  const isScopeFenced = () =>
    fences.isIdFenced('contacts', cleanGroupId, fetchToken) ||
    (cleanBookId !== null && fences.isIdFenced('contacts', cleanBookId, fetchToken)) ||
    Boolean(deps.syncState?.hasNewerGroupMembershipMutation(cleanGroupId, fetchToken));

  if (isScopeFenced()) {
    return {
      ok: true,
      skipped: true,
      stoppedReason: null,
      groupId: cleanGroupId,
      droppedByFence: true,
      bulkUpdated: 0,
      ftsUpdated: 0,
      indexKeysDeleted: 0,
    };
  }

  const persisted = await persistCacheWriteSafely(
    deps,
    'contacts:group-members',
    false,
    (scope) =>
      scope.runTransaction(async (tx) => {
        if (isScopeFenced()) {
          return {
            droppedByFence: true,
            bulkUpdated: 0,
            ftsUpdated: 0,
            indexKeysDeleted: 0,
          };
        }

        const resolvedGroupBookId = await resolveGroupAddressBookIdTx(
          tx,
          cleanGroupId,
          cleanBookId,
        );
        if (
          resolvedGroupBookId !== null &&
          fences.isIdFenced('contacts', resolvedGroupBookId, fetchToken)
        ) {
          return {
            droppedByFence: true,
            bulkUpdated: 0,
            ftsUpdated: 0,
            indexKeysDeleted: 0,
          };
        }

        const bulkRows = cleanBookId
          ? await tx.getAll<{
              readonly contact_id: string;
              readonly address_book_id: string;
              readonly group_ids_json: string;
            }>(
              `SELECT contact_id, address_book_id, group_ids_json
               FROM contacts_cached_items
               WHERE address_book_id = ?
                  OR (json_valid(group_ids_json) AND EXISTS (SELECT 1 FROM json_each(group_ids_json) WHERE json_each.value = ?))`,
              [cleanBookId, cleanGroupId],
            )
          : await tx.getAll<{
              readonly contact_id: string;
              readonly address_book_id: string;
              readonly group_ids_json: string;
            }>('SELECT contact_id, address_book_id, group_ids_json FROM contacts_cached_items');

        let bulkUpdated = 0;
        for (const row of bulkRows) {
          if (
            fences.isIdFenced('contacts', row.contact_id, fetchToken) ||
            fences.isIdFenced('contacts', row.address_book_id, fetchToken)
          ) {
            continue;
          }
          const existing = parseJsonStringArray(row.group_ids_json);
          const hasGroup = existing.includes(cleanGroupId);
          // Never attach a group to a Contact whose current Address Book does not
          // own the group (and strip the group if the Contact moved away).
          const inGroupBook =
            resolvedGroupBookId === null || row.address_book_id === resolvedGroupBookId;
          const shouldHave = inGroupBook && memberSet.has(row.contact_id);
          if (hasGroup === shouldHave) {
            continue;
          }
          const next = shouldHave
            ? dedupeIds([...existing, cleanGroupId])
            : existing.filter((id) => id !== cleanGroupId);
          await tx.run('UPDATE contacts_cached_items SET group_ids_json = ? WHERE contact_id = ?', [
            JSON.stringify(next),
            row.contact_id,
          ]);
          bulkUpdated += 1;
        }

        const ftsRows = cleanBookId
          ? await tx.getAll<{
              readonly contact_id: string;
              readonly address_book_id: string;
              readonly group_ids_json: string;
            }>(
              `SELECT contact_id, address_book_id, group_ids_json
               FROM contacts_search_items
               WHERE address_book_id = ?
                  OR (json_valid(group_ids_json) AND EXISTS (SELECT 1 FROM json_each(group_ids_json) WHERE json_each.value = ?))`,
              [cleanBookId, cleanGroupId],
            )
          : await tx.getAll<{
              readonly contact_id: string;
              readonly address_book_id: string;
              readonly group_ids_json: string;
            }>('SELECT contact_id, address_book_id, group_ids_json FROM contacts_search_items');

        let ftsUpdated = 0;
        for (const row of ftsRows) {
          if (
            fences.isIdFenced('contacts', row.contact_id, fetchToken) ||
            fences.isIdFenced('contacts', row.address_book_id, fetchToken)
          ) {
            continue;
          }
          const existing = parseJsonStringArray(row.group_ids_json);
          const hasGroup = existing.includes(cleanGroupId);
          const inGroupBook =
            resolvedGroupBookId === null || row.address_book_id === resolvedGroupBookId;
          const shouldHave = inGroupBook && memberSet.has(row.contact_id);
          if (hasGroup === shouldHave) {
            continue;
          }
          const next = shouldHave
            ? dedupeIds([...existing, cleanGroupId])
            : existing.filter((id) => id !== cleanGroupId);
          await tx.run('UPDATE contacts_search_items SET group_ids_json = ? WHERE contact_id = ?', [
            JSON.stringify(next),
            row.contact_id,
          ]);
          ftsUpdated += 1;
        }

        const indexKeysDeleted =
          bulkUpdated > 0 || ftsUpdated > 0
            ? await deleteAffectedCachedIndexKeysTx(tx, {
                groupIds: [cleanGroupId],
                onIndexInvalidated: deps.indexInvalidation?.bump,
              })
            : 0;

        return {
          droppedByFence: false,
          bulkUpdated,
          ftsUpdated,
          indexKeysDeleted,
        };
      }),
    {
      expectedGeneration,
      priority,
      signal: options?.signal,
      diskFullGuard: options?.diskFullGuard,
      useFtsLane: true,
    },
  );

  if (persisted.kind === 'error') {
    return {
      ok: false,
      skipped: false,
      stoppedReason: null,
      error: persisted.error,
      groupId: cleanGroupId,
      droppedByFence: false,
      bulkUpdated: 0,
      ftsUpdated: 0,
      indexKeysDeleted: 0,
    };
  }
  if (persisted.kind !== 'completed') {
    return {
      ok: true,
      skipped: false,
      stoppedReason: null,
      groupId: cleanGroupId,
      droppedByFence: false,
      bulkUpdated: 0,
      ftsUpdated: 0,
      indexKeysDeleted: 0,
    };
  }
  if (!persisted.outcome.ok) {
    return {
      ok: false,
      skipped: true,
      stoppedReason: persisted.outcome.reason,
      ...(persisted.outcome.error !== undefined ? { error: persisted.outcome.error } : {}),
      groupId: cleanGroupId,
      droppedByFence: false,
      bulkUpdated: 0,
      ftsUpdated: 0,
      indexKeysDeleted: 0,
    };
  }
  if (!persisted.outcome.value.ok) {
    return {
      ok: false,
      skipped: true,
      stoppedReason: persisted.outcome.value.reason,
      ...(persisted.outcome.value.error !== undefined
        ? { error: persisted.outcome.value.error }
        : {}),
      groupId: cleanGroupId,
      droppedByFence: false,
      bulkUpdated: 0,
      ftsUpdated: 0,
      indexKeysDeleted: 0,
    };
  }
  const value = persisted.outcome.value.value;
  return {
    ok: true,
    skipped: value.droppedByFence,
    stoppedReason: null,
    groupId: cleanGroupId,
    droppedByFence: value.droppedByFence,
    bulkUpdated: value.bulkUpdated,
    ftsUpdated: value.ftsUpdated,
    indexKeysDeleted: value.indexKeysDeleted,
  };
}

/**
 * Full-budget sweep (`reconcileObservedContacts`): atomically identifies stale
 * un-observed Contacts from `contacts_cached_items` (`cached_at <= cutoff`)
 * UNION search-only rows in `contacts_search_items` (`indexed_at <= cutoff`),
 * cascades `recent_opened_items` BEFORE deletion, deletes them from both tables,
 * and drops affected `contacts:cached:index:*` keys when rows are deleted
 * (never applying tombstone fences).
 */
export async function reconcileObservedContactsInStore(
  deps: ContactsProjectionsReconcileDeps,
  observedIds: readonly string[],
  options?: ReconcileObservedContactsOptions,
): Promise<ReconcileObservedContactsResult> {
  const observedSet = new Set(dedupeIds(observedIds));
  const bookId = nullableText(options?.addressBookId);
  const cutoffIso = nullableText(options?.onlyAtOrBeforeCachedAt);

  const { queue, fences } = deps.core;
  const expectedGeneration = options?.expectedGeneration ?? queue.captureGeneration();
  const priority: CacheOperationPriority = options?.priority ?? 'background';

  const persisted = await persistCacheWriteSafely(
    deps,
    'contacts:reconcile-observed',
    false,
    (scope) =>
      scope.runTransaction(async (tx) => {
        const bulkClauses: string[] = [];
        const bulkParams: SqliteBindValue[] = [];
        if (bookId) {
          bulkClauses.push('address_book_id = ?');
          bulkParams.push(bookId);
        }
        if (cutoffIso) {
          bulkClauses.push('cached_at <= ?');
          bulkParams.push(cutoffIso);
        }
        const bulkWhereSql = bulkClauses.length > 0 ? `WHERE ${bulkClauses.join(' AND ')}` : '';

        const searchClauses: string[] = [
          'NOT EXISTS (SELECT 1 FROM contacts_cached_items c WHERE c.contact_id = s.contact_id)',
        ];
        const searchParams: SqliteBindValue[] = [];
        if (bookId) {
          searchClauses.push('s.address_book_id = ?');
          searchParams.push(bookId);
        }
        if (cutoffIso) {
          searchClauses.push('s.indexed_at <= ?');
          searchParams.push(cutoffIso);
        }
        const searchWhereSql = `WHERE ${searchClauses.join(' AND ')}`;

        const candidateRows = await tx.getAll<{ readonly contact_id: string }>(
          `SELECT contact_id FROM contacts_cached_items ${bulkWhereSql}
           UNION
           SELECT s.contact_id FROM contacts_search_items s ${searchWhereSql}`,
          [...bulkParams, ...searchParams],
        );

        const staleIds: string[] = [];
        for (const row of candidateRows) {
          if (observedSet.has(row.contact_id)) {
            continue;
          }
          if (cutoffIso) {
            const movedAt = deps.syncState?.getMovedAt(row.contact_id);
            if (movedAt && movedAt > cutoffIso) {
              continue;
            }
          }
          staleIds.push(row.contact_id);
        }

        if (staleIds.length === 0) {
          return {
            deletedIds: [] as string[],
            bulkDeleted: 0,
            ftsDeleted: 0,
            recentItemsRemoved: 0,
            indexKeysDeleted: 0,
          };
        }

        // Reuse atomic eviction helper WITHOUT a fenceEpoch (sweeps never fence).
        return evictContactsInTx(tx, {
          contactIds: staleIds,
          fences,
          onIndexInvalidated: deps.indexInvalidation?.bump,
        });
      }),
    {
      expectedGeneration,
      priority,
      signal: options?.signal,
      diskFullGuard: options?.diskFullGuard,
      useFtsLane: true,
    },
  );

  if (persisted.kind === 'error') {
    return {
      ok: false,
      skipped: false,
      stoppedReason: null,
      error: persisted.error,
      deletedIds: [],
      bulkDeleted: 0,
      ftsDeleted: 0,
      recentItemsRemoved: 0,
      indexKeysDeleted: 0,
    };
  }
  if (persisted.kind !== 'completed') {
    return {
      ok: true,
      skipped: false,
      stoppedReason: null,
      deletedIds: [],
      bulkDeleted: 0,
      ftsDeleted: 0,
      recentItemsRemoved: 0,
      indexKeysDeleted: 0,
    };
  }
  if (!persisted.outcome.ok) {
    return {
      ok: false,
      skipped: true,
      stoppedReason: persisted.outcome.reason,
      ...(persisted.outcome.error !== undefined ? { error: persisted.outcome.error } : {}),
      deletedIds: [],
      bulkDeleted: 0,
      ftsDeleted: 0,
      recentItemsRemoved: 0,
      indexKeysDeleted: 0,
    };
  }
  if (!persisted.outcome.value.ok) {
    return {
      ok: false,
      skipped: true,
      stoppedReason: persisted.outcome.value.reason,
      ...(persisted.outcome.value.error !== undefined
        ? { error: persisted.outcome.value.error }
        : {}),
      deletedIds: [],
      bulkDeleted: 0,
      ftsDeleted: 0,
      recentItemsRemoved: 0,
      indexKeysDeleted: 0,
    };
  }
  const value = persisted.outcome.value.value;
  return {
    ok: true,
    skipped: false,
    stoppedReason: null,
    deletedIds: value.deletedIds,
    bulkDeleted: value.bulkDeleted,
    ftsDeleted: value.ftsDeleted,
    recentItemsRemoved: value.recentItemsRemoved,
    indexKeysDeleted: value.indexKeysDeleted,
  };
}

function isContactGroupResourceType(resourceType: string): boolean {
  return resourceType === 'contact_group' || resourceType === 'group';
}

/**
 * Contacts delta-sync reconciliation delegate (`SyncReconcileStoreDelegates['contacts']`)
 * executed atomically inside `createSyncReconcileCoordinator`'s bounded SQLite
 * chunk transaction and shared FTS5 write lane.
 *
 * Implements the full Spec #1710 Contacts cache operation matrix:
 * - `contact` `delete`: cascades `recent_opened_items` BEFORE deleting bulk + FTS5,
 *   drops affected `contacts:cached:index:*` keys, and fences `contactId`.
 * - `contact` `upsert` with changed `parent_id` (move): updates `address_book_id`
 *   in place (plus `summary_json` & `detail_json.card`), resets `group_ids_json = '[]'`
 *   across both bulk & FTS5, updates `contacts_cached_items.etag` when `etag` differs
 *   while keeping `detail_json` readable offline (`detail.etag !== row.etag` triggers
 *   re-hydration), and drops affected `contacts:cached:index:*` keys.
 * - `contact` `upsert` with newer `etag` (same-book edit): updates
 *   `contacts_cached_items.etag` while keeping `detail_json` readable offline.
 * - `address_book` `delete`: `O(1)` book-only fence (never fencing child Contact IDs),
 *   bulk UNION FTS5 `recent_opened_items` cascade BEFORE deleting bulk + FTS5 rows,
 *   prunes cached Address Books & Groups, and drops `index:<bookId>:*` & `index:all:*`
 *   via escaped `LIKE`.
 * - `contact_group` / `group` `delete`: strips `groupId` across bulk + FTS5, fences
 *   `groupId` in the delegate, prunes cached Contact Groups, and drops
 *   `index:*:*:<groupId>` via escaped `LIKE`.
 */
export async function reconcileContactsSyncChangeInTx(
  change: StoreSyncChange,
  context: StoreSyncReconcileDelegateContext,
  options?: {
    readonly onIndexInvalidated?: () => void;
    readonly syncState?: ContactsSyncStateTracker;
    readonly now?: () => string;
  },
): Promise<StoreSyncReconcileDelegateResult | void> {
  if (change.pillar.trim().toLowerCase() !== 'contacts') {
    return;
  }
  const resourceId = change.resource_id.trim();
  if (!resourceId) {
    return;
  }
  const resourceType = change.resource_type.trim().toLowerCase();
  const op = change.op.trim().toLowerCase();
  const { tx } = context;

  if (resourceType === 'contact') {
    if (op === 'delete') {
      const evicted = await evictContactsInTx(tx, {
        contactIds: [resourceId],
        fences: context.fences,
        fenceEpoch: context.markEpoch,
        shouldFenceId: (id) => !context.hasLaterLiveUpsert('contacts', id),
        onIndexInvalidated: options?.onIndexInvalidated,
      });
      return {
        evicted: evicted.bulkDeleted + evicted.ftsDeleted,
        recentItemsRemoved: evicted.recentItemsRemoved,
      };
    }

    if (op === 'upsert') {
      const parentId = nullableText(change.parent_id);
      const incomingEtag = nullableText(change.etag);

      if (parentId !== null || incomingEtag !== null) {
        options?.syncState?.recordSyncUpsert(resourceId, context.fences.captureFetchToken(), {
          addressBookId: parentId,
          etag: incomingEtag,
        });
      }

      const existingBulk = await tx.getFirst<{
        readonly address_book_id: string;
        readonly summary_json: string;
        readonly detail_json: string | null;
        readonly etag: string | null;
      }>(
        `SELECT address_book_id, summary_json, detail_json, etag
         FROM contacts_cached_items
         WHERE contact_id = ?`,
        [resourceId],
      );
      const existingSearch = await tx.getFirst<{ readonly address_book_id: string }>(
        'SELECT address_book_id FROM contacts_search_items WHERE contact_id = ?',
        [resourceId],
      );

      const bulkMoved =
        existingBulk !== null && parentId !== null && existingBulk.address_book_id !== parentId;
      const searchMoved =
        existingSearch !== null && parentId !== null && existingSearch.address_book_id !== parentId;

      if (bulkMoved || searchMoved) {
        const affectedBookIds = new Set<string>([parentId!]);
        if (existingBulk?.address_book_id.trim()) {
          affectedBookIds.add(existingBulk.address_book_id.trim());
        }
        if (existingSearch?.address_book_id.trim()) {
          affectedBookIds.add(existingSearch.address_book_id.trim());
        }

        if (bulkMoved) {
          const etagChanged = incomingEtag !== null && incomingEtag !== existingBulk.etag;
          const nextEtag = etagChanged ? incomingEtag : existingBulk.etag;
          const nextSummaryJson = patchSummaryJson(existingBulk.summary_json, {
            addressBookId: parentId!,
            ...(etagChanged ? { etag: incomingEtag } : {}),
          });
          // Keep `detail_json` readable offline (and keep its original `detail.etag`
          // intact so `detail.etag !== row.etag` triggers online re-hydration).
          const nextDetailJson = patchDetailJsonAddressBook(existingBulk.detail_json, parentId!);
          await tx.run(
            `UPDATE contacts_cached_items
             SET address_book_id = ?,
                 group_ids_json = '[]',
                 summary_json = ?,
                 detail_json = ?,
                 etag = ?
             WHERE contact_id = ?`,
            [parentId!, nextSummaryJson, nextDetailJson, nextEtag, resourceId],
          );
        } else if (
          existingBulk !== null &&
          incomingEtag !== null &&
          incomingEtag !== existingBulk.etag
        ) {
          const nextSummaryJson = patchSummaryJson(existingBulk.summary_json, {
            etag: incomingEtag,
          });
          await tx.run(
            'UPDATE contacts_cached_items SET etag = ?, summary_json = ? WHERE contact_id = ?',
            [incomingEtag, nextSummaryJson, resourceId],
          );
        }

        if (searchMoved) {
          // Leave `contacts_search_items.etag` untouched so the next summary/detail
          // fetch still refreshes indexed emails/phones when `etag` changed.
          await tx.run(
            `UPDATE contacts_search_items
             SET address_book_id = ?,
                 group_ids_json = '[]'
             WHERE contact_id = ?`,
            [parentId!, resourceId],
          );
        }

        await deleteAffectedCachedIndexKeysTx(tx, {
          includeAll: true,
          addressBookIds: [...affectedBookIds],
          onIndexInvalidated: options?.onIndexInvalidated,
        });

        options?.syncState?.recordMoved(resourceId, options?.now?.() ?? new Date().toISOString());
      } else if (
        existingBulk !== null &&
        incomingEtag !== null &&
        incomingEtag !== existingBulk.etag
      ) {
        // Same-book newer-ETag edit: update `etag` (and `summary_json.etag`) while
        // keeping `detail_json` readable offline (`detail.etag !== row.etag` marks
        // stale for background re-hydration on the next online refresh).
        const nextSummaryJson = patchSummaryJson(existingBulk.summary_json, {
          etag: incomingEtag,
        });
        await tx.run(
          'UPDATE contacts_cached_items SET etag = ?, summary_json = ? WHERE contact_id = ?',
          [incomingEtag, nextSummaryJson, resourceId],
        );
      }

      return { evicted: 0, recentItemsRemoved: 0 };
    }
    return;
  }

  if (resourceType === 'address_book' && op === 'delete') {
    const evicted = await evictAddressBookInTx(tx, {
      bookId: resourceId,
      fences: context.fences,
      fenceEpoch: context.markEpoch,
      shouldFenceBook: !context.hasLaterLiveUpsert('contacts', resourceId),
      onIndexInvalidated: options?.onIndexInvalidated,
    });
    return {
      evicted: evicted.bulkDeleted + evicted.ftsDeleted,
      recentItemsRemoved: evicted.recentItemsRemoved,
    };
  }

  if (isContactGroupResourceType(resourceType) && op === 'delete') {
    await removeGroupInTx(tx, {
      groupId: resourceId,
      fences: context.fences,
      fenceEpoch: context.markEpoch,
      shouldFenceGroup: !context.hasLaterLiveUpsert('contacts', resourceId),
      onIndexInvalidated: options?.onIndexInvalidated,
    });
    return { evicted: 0, recentItemsRemoved: 0 };
  }
}

export function createContactsSyncReconcileDelegate(
  deps?: Pick<ContactsProjectionsReconcileDeps, 'indexInvalidation' | 'syncState'>,
): StoreSyncReconcileDelegate {
  return (change, context) =>
    reconcileContactsSyncChangeInTx(change, context, {
      onIndexInvalidated: deps?.indexInvalidation?.bump,
      syncState: deps?.syncState,
    });
}
