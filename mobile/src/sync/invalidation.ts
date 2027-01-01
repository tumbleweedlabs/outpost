import type { QueryClient, QueryKey } from '@tanstack/react-query';

import { evictAuthorizedImageCache } from '../core/authorized-image-cache';
import {
  deleteCachedMailConversations,
  deleteCachedMailConversationsByAccount,
  deleteCachedMailConversationsByFolder,
  deleteCachedMailMessages,
  deleteCachedMailMessagesByAccount,
  deleteCachedMailMessagesByFolder,
  deleteCachedMailMessagesByThread,
  getCachedMailConversation,
  getCachedMailMessage,
  listCachedMailMessages,
  runWithDiskFullGuard,
  upsertCachedMailConversations,
  type DiskFullGuard,
} from '../storage/bulk-cache';
import type { CacheStore } from '../storage/cache-db';
import { reconcileSearchIndexForSyncChanges } from '../storage/search-index';
import type { ReconcileSyncChangesResult, SyncReconcileCoordinator } from '../stores/core';
import type { NotesReadThroughStore } from '../stores/notes';
import type { SyncChangeItem } from './types';

export type SyncPillarInvalidator = (
  queryClient: QueryClient,
  change: SyncChangeItem,
) => void | Promise<void>;

export type SyncPillarInvalidationRegistry = Readonly<Record<string, SyncPillarInvalidator>>;

/**
 * Minimal store-reconciliation surface consumed by live sync invalidation,
 * `runDeltaCatchUp`, and `MobileSyncEngine` (`#1696`). Satisfied directly by
 * `MobileAppStores` and `SyncReconcileCoordinator`.
 */
export type SyncReconcileStores = Pick<
  SyncReconcileCoordinator,
  'markSyncTombstones' | 'reconcileSyncChanges'
>;

export interface InvalidateQueriesForChangesOptions {
  /**
   * Read-through store reconciliation coordinator. When provided,
   * `stores.markSyncTombstones(changes)` executes synchronously BEFORE
   * `flushRecordedKeys()` triggers active TanStack Query refetches, and
   * `stores.reconcileSyncChanges(changes, { tombstoneMark, ... })` reconciles
   * offline FTS5 tables, `recent_opened_items`, Tasks bulk tables, and legacy
   * bulk reconcilers in a single coordinated pass.
   */
  readonly stores?: SyncReconcileStores;
  /**
   * Legacy fallback `CacheStore` used ONLY when `stores` is omitted (e.g.
   * isolated unit tests without `MobileAppStores`). Ignored when `stores` is
   * provided so reconciliation never runs twice.
   */
  readonly cacheStore?: CacheStore;
  /** Optional `CacheStore.getRebuildGeneration()` captured before fetching deltas. */
  readonly expectedGeneration?: number;
  /** Optional abort signal forwarded into `stores.reconcileSyncChanges`. */
  readonly signal?: AbortSignal;
}

export interface InvalidateQueriesForChangesResult {
  /** Result from `stores.reconcileSyncChanges`, or `null` when `options.stores` was not provided. */
  readonly reconcileResult: ReconcileSyncChangesResult | null;
}

interface BatchReconcileConsumer {
  beginBatch(queryClient: QueryClient): void;
  onReconcileComplete(result: ReconcileSyncChangesResult | null): void;
}

const BATCH_RECONCILE_CONSUMERS = Symbol('outpost.sync.batchReconcileConsumers');

interface RegistryWithBatchConsumers extends SyncPillarInvalidationRegistry {
  readonly [BATCH_RECONCILE_CONSUMERS]?: readonly BatchReconcileConsumer[];
}

function getBatchReconcileConsumers(
  registry: SyncPillarInvalidationRegistry | undefined,
): readonly BatchReconcileConsumer[] {
  if (!registry) {
    return [];
  }
  const consumers = (registry as RegistryWithBatchConsumers)[BATCH_RECONCILE_CONSUMERS];
  return Array.isArray(consumers) ? consumers : [];
}

export function defaultQueryKeysForChange(change: SyncChangeItem): readonly QueryKey[] {
  const pillar = change.pillar.trim().toLowerCase();
  switch (pillar) {
    case 'mail':
      return [['mail']];
    case 'drive':
      return [['drive'], ['notes'], ['tags'], ['storage-usage']];
    case 'notes':
      return [['notes'], ['drive'], ['tags']];
    case 'calendar':
      return [['calendar'], ['calendar-birthdays']];
    case 'contacts':
      return [
        ['contacts'],
        ['calendar-birthdays'],
        ['mail', 'sender-photos'],
        ['unified-search', 'sender-photos'],
        ['calendar', 'attendee-photos'],
      ];
    case 'tasks':
      return [['tasks'], ['tags']];
    case 'settings': {
      const resourceType = change.resource_type.trim().toLowerCase();
      if (resourceType === 'preferences') {
        return [['settings'], ['me', 'preferences']];
      }
      if (resourceType === 'push_device') {
        return [['push', 'devices']];
      }
      return [['settings']];
    }
    case 'notifications':
      return [['notifications']];
    case 'shares':
      return [['shares'], ['drive']];
    default:
      return pillar ? [[pillar]] : [];
  }
}

/**
 * Returns true when a Workspace delta change invalidates `['me', 'preferences']`.
 */
export function isPreferencesSyncChange(change: SyncChangeItem): boolean {
  return (
    change.pillar.trim().toLowerCase() === 'settings' &&
    change.resource_type.trim().toLowerCase() === 'preferences'
  );
}

/**
 * Returns true when a Workspace delta change invalidates `['push', 'devices']` (#1328).
 */
export function isPushDeviceSyncChange(change: SyncChangeItem): boolean {
  return (
    change.pillar.trim().toLowerCase() === 'settings' &&
    change.resource_type.trim().toLowerCase() === 'push_device'
  );
}

function evictContactPhotoCacheForChange(change: SyncChangeItem): void {
  if (change.pillar.trim().toLowerCase() !== 'contacts') {
    return;
  }
  const resourceType = change.resource_type.trim().toLowerCase();
  if (
    resourceType === 'address_book' ||
    resourceType === 'contact_group' ||
    resourceType === 'group'
  ) {
    return;
  }
  const contactId = change.resource_id.trim();
  if (!contactId) {
    return;
  }
  evictAuthorizedImageCache(`/api/v1/contacts/${encodeURIComponent(contactId)}/photo`);
}

/**
 * Invalidates the default TanStack Query keys for a single delta change without
 * awaiting active refetch completion, returning the invalidated keys.
 *
 * When tab focus state is tracked, focused-tab keys use `refetchType: 'active'`
 * while inactive mounted-tab keys use `refetchType: 'none'` (reconciled by
 * coalesced quiet background refreshers or on tab focus).
 */
export function invalidateDefaultQueriesForChange(
  queryClient: QueryClient,
  change: SyncChangeItem,
): readonly QueryKey[] {
  evictContactPhotoCacheForChange(change);
  const keys = defaultQueryKeysForChange(change);
  for (const queryKey of keys) {
    invalidateQueryKeyForTabFocus(queryClient, queryKey);
  }
  return keys;
}

/**
 * Builds a `SyncPillarInvalidationRegistry` that keeps all default `settings`
 * invalidations intact and invokes `onPreferencesChanged` whenever a sync change
 * invalidates `['me', 'preferences']` (from either SSE `item.changed` or delta
 * catch-up).
 */
export function createPreferencesInvalidationRegistry(
  onPreferencesChanged: (change: SyncChangeItem) => void | Promise<void>,
): SyncPillarInvalidationRegistry {
  return {
    settings: (queryClient, change) => {
      invalidateDefaultQueriesForChange(queryClient, change);
      if (isPreferencesSyncChange(change)) {
        void onPreferencesChanged(change);
      }
    },
  };
}

/**
 * Builds a `SyncPillarInvalidationRegistry` that keeps all default `settings`
 * invalidations intact and invokes `onPushDeviceChanged` whenever a sync change
 * updates a push device (`pillar: 'settings'`, `resource_type: 'push_device'`).
 */
export function createPushDeviceInvalidationRegistry(
  onPushDeviceChanged: (change: SyncChangeItem) => void | Promise<void>,
): SyncPillarInvalidationRegistry {
  return {
    settings: (queryClient, change) => {
      invalidateDefaultQueriesForChange(queryClient, change);
      if (isPushDeviceSyncChange(change)) {
        void onPushDeviceChanged(change);
      }
    },
  };
}

/**
 * Builds a `SyncPillarInvalidationRegistry` that keeps default `notes` and
 * `drive` TanStack Query invalidations intact while coalescing changed note IDs
 * from a sync batch into a single incremental refresh of `notes_offline_text`.
 */
export function createNotesHydratorInvalidationRegistry(
  notesStore: Pick<NotesReadThroughStore, 'queueSyncChanges'>,
): SyncPillarInvalidationRegistry {
  const handleChange: SyncPillarInvalidator = (queryClient, change) => {
    invalidateDefaultQueriesForChange(queryClient, change);
    notesStore.queueSyncChanges([change]);
  };
  return {
    notes: handleChange,
    drive: handleChange,
  };
}

export const APP_TAB_PILLARS: ReadonlySet<string> = new Set([
  'mail',
  'calendar',
  'contacts',
  'tasks',
  'drive',
  'notes',
]);

/**
 * Top-level TanStack Query roots kept fresh by `MobileSyncEngine` delta sync
 * (`/api/v1/sync/changes` + SSE `item.changed`). Non-delta queries (such as
 * Unified Search results or job polling) keep `staleTime: 0` on mount so they
 * never serve stale ephemeral search results.
 */
export const DELTA_SYNCED_QUERY_ROOTS: ReadonlySet<string> = new Set([
  'mail',
  'calendar',
  'calendar-birthdays',
  'contacts',
  'tasks',
  'drive',
  'notes',
  'tags',
  'shares',
  'notifications',
  'settings',
  'storage-usage',
]);

/** Returns `true` when `queryKey` is kept fresh by `MobileSyncEngine` delta sync. */
export function isDeltaSyncedQueryKey(queryKey: QueryKey): boolean {
  const root = typeof queryKey[0] === 'string' ? queryKey[0].trim().toLowerCase() : '';
  if (!root) {
    return false;
  }
  if (DELTA_SYNCED_QUERY_ROOTS.has(root)) {
    return true;
  }
  const second = typeof queryKey[1] === 'string' ? queryKey[1].trim().toLowerCase() : '';
  if (root === 'me' && second === 'preferences') {
    return true;
  }
  if (root === 'push' && second === 'devices') {
    return true;
  }
  return false;
}

type SplitInvalidationRefetchType = 'active' | 'none';
export type TabFocusChangeListener = (pillar: string, active: boolean) => void;

const focusedTabsByPillar = new Map<string, boolean>();
const visibleSurfacesByPillar = new Map<string, Set<string>>();
const tabFocusListeners = new Set<TabFocusChangeListener>();

function normalizePillarKey(pillar: string): string {
  return pillar.trim().toLowerCase();
}

/**
 * Registers or clears an auxiliary on-screen UI surface (such as the Workbench
 * drawer's Tasks panel) that actively renders a pillar's queries even while
 * another App tab is focused (#1406).
 */
export function setPillarSurfaceVisible(surfaceId: string, pillar: string, visible: boolean): void {
  const normalizedSurface = surfaceId.trim();
  const normalizedPillar = normalizePillarKey(pillar);
  if (!normalizedSurface || !normalizedPillar) {
    return;
  }
  const existing = visibleSurfacesByPillar.get(normalizedPillar);
  const wasVisible = existing ? existing.size > 0 : false;
  if (visible) {
    const set = existing ?? new Set<string>();
    set.add(normalizedSurface);
    visibleSurfacesByPillar.set(normalizedPillar, set);
  } else if (existing) {
    existing.delete(normalizedSurface);
    if (existing.size === 0) {
      visibleSurfacesByPillar.delete(normalizedPillar);
    }
  }
  const isNowVisible = (visibleSurfacesByPillar.get(normalizedPillar)?.size ?? 0) > 0;
  if (wasVisible !== isNowVisible && !isTabFocused(normalizedPillar)) {
    for (const listener of [...tabFocusListeners]) {
      listener(normalizedPillar, isNowVisible);
    }
  }
}

export function isPillarSurfaceVisible(pillar: string): boolean {
  const key = normalizePillarKey(pillar);
  if (!key) {
    return false;
  }
  return (visibleSurfacesByPillar.get(key)?.size ?? 0) > 0;
}

/** Returns `true` when `pillar` is either the focused tab or visibly rendered by an open surface (e.g. Workbench). */
export function isPillarVisibleOnScreen(pillar: string): boolean {
  return isTabFocused(pillar) || isPillarSurfaceVisible(pillar);
}

/**
 * Maps a TanStack Query key to its owning App tab pillar (`'mail'`, `'calendar'`,
 * `'contacts'`, `'tasks'`, `'drive'`, or `'notes'`), or `null` for shell/global
 * queries (`['settings']`, `['me', 'preferences']`, `['push', 'devices']`, etc.).
 */
export function getTabPillarForQueryKey(queryKey: QueryKey): string | null {
  const root = typeof queryKey[0] === 'string' ? normalizePillarKey(queryKey[0]) : '';
  if (!root) {
    return null;
  }
  if (root === 'calendar-birthdays') {
    return 'calendar';
  }
  return APP_TAB_PILLARS.has(root) ? root : null;
}

/**
 * Returns the most recently focused tab pillar, or `null` when no tab focus has
 * been registered.
 */
export function getFocusedTabPillar(): string | null {
  let focused: string | null = null;
  for (const [pillar, active] of focusedTabsByPillar.entries()) {
    if (active) {
      focused = pillar;
    }
  }
  return focused;
}

/**
 * Subscribes to tab-focus transitions emitted by `setTabFocused`.
 */
export function subscribeTabFocusChange(listener: TabFocusChangeListener): () => void {
  tabFocusListeners.add(listener);
  return () => {
    tabFocusListeners.delete(listener);
  };
}

function resolveRefetchTypeForQueryKey(
  queryKey: QueryKey,
): SplitInvalidationRefetchType | undefined {
  const tabPillar = getTabPillarForQueryKey(queryKey);
  if (!tabPillar || focusedTabsByPillar.size === 0) {
    return undefined;
  }
  return isPillarVisibleOnScreen(tabPillar) ? 'active' : 'none';
}

function invalidateQueryKeyForTabFocus(
  queryClient: QueryClient,
  queryKey: QueryKey,
  overrideRefetchType?: SplitInvalidationRefetchType,
): void {
  const refetchType = overrideRefetchType ?? resolveRefetchTypeForQueryKey(queryKey);
  if (refetchType !== undefined) {
    void queryClient.invalidateQueries({ queryKey, refetchType });
    // Always keep the shell Tasks due badge fresh when a Tasks delta arrives
    // while Tasks is inactive (even under Low Power Mode when quiet refresh defers).
    if (
      refetchType === 'none' &&
      queryKey.length === 1 &&
      typeof queryKey[0] === 'string' &&
      queryKey[0].trim().toLowerCase() === 'tasks'
    ) {
      void queryClient.invalidateQueries({ queryKey: ['tasks', 'counts'], refetchType: 'active' });
    }
  } else {
    void queryClient.invalidateQueries({ queryKey });
  }
}

/**
 * Reconciles active queries belonging to `pillar` that were previously marked
 * stale via `refetchType: 'none'` while that tab was hidden. Fires zero refetches
 * when all queries for `pillar` are already fresh.
 */
export function refetchInvalidatedQueriesForPillar(queryClient: QueryClient, pillar: string): void {
  const normalized = normalizePillarKey(pillar);
  if (!normalized || !APP_TAB_PILLARS.has(normalized)) {
    return;
  }
  void queryClient.refetchQueries({
    type: 'active',
    predicate: (query) =>
      query.state.isInvalidated && getTabPillarForQueryKey(query.queryKey) === normalized,
  });
}

/**
 * Tracks whether a given App tab (`'mail'`, `'calendar'`, `'contacts'`, `'tasks'`,
 * `'drive'`, `'notes'`, `'settings'`, ...) is currently focused (distinct from
 * mounted-but-hidden Expo Router tab screens, which keep React Query observers
 * active while another tab is open).
 */
export function setTabFocused(pillar: string, active: boolean): void {
  const key = normalizePillarKey(pillar);
  if (!key) {
    return;
  }
  const wasActive = focusedTabsByPillar.get(key) === true;
  if (wasActive === active) {
    return;
  }
  if (active) {
    focusedTabsByPillar.delete(key);
    focusedTabsByPillar.set(key, true);
  } else {
    focusedTabsByPillar.delete(key);
  }
  for (const listener of [...tabFocusListeners]) {
    listener(key, active);
  }
}

export function isTabFocused(pillar: string): boolean {
  const key = normalizePillarKey(pillar);
  if (!key) {
    return false;
  }
  return focusedTabsByPillar.get(key) === true;
}

/** Clears all tracked tab-focus and auxiliary surface visibility state (primarily for deterministic unit tests). */
export function resetTabFocusState(): void {
  focusedTabsByPillar.clear();
  visibleSurfacesByPillar.clear();
}

/**
 * Tracks whether the Mail screen is currently focused (distinct from mounted-but-hidden
 * Expo Router tab screens, which keep React Query observers active while another tab is open).
 */
export function setMailTabFocused(active: boolean): void {
  setTabFocused('mail', active);
}

export function isMailTabFocused(): boolean {
  return isTabFocused('mail');
}

function isMailMessageResourceType(resourceType: string, id: string): boolean {
  return resourceType === 'mail_message' || resourceType === 'message' || id.startsWith('msg_');
}

function isMailConversationResourceType(resourceType: string, id: string): boolean {
  return (
    resourceType === 'mail_conversation' ||
    resourceType === 'conversation' ||
    resourceType === 'thread' ||
    id.startsWith('thr_')
  );
}

function isMailFolderResourceType(resourceType: string, id: string): boolean {
  return (
    resourceType === 'mail_folder' ||
    resourceType === 'folder' ||
    id.startsWith('mfl_') ||
    id.startsWith('fld_')
  );
}

function isMailAccountResourceType(resourceType: string, id: string): boolean {
  return (
    resourceType === 'mail_account' ||
    resourceType === 'account' ||
    id.startsWith('mac_') ||
    id.startsWith('acc_')
  );
}

export interface ReconcileMailBulkCacheResult {
  /** Multi-message threads that still have remaining messages and should be refetched. */
  readonly affectedThreadIds: readonly string[];
}

/**
 * Reconciles `mail` delete tombstones from `/api/v1/sync/changes` or SSE
 * `item.changed` against `cache.db`'s indexed `mail_cached_conversations` and
 * `mail_cached_messages` tables. Stops cleanly on disk-full errors without throwing.
 */
export async function reconcileMailBulkCacheForSyncChanges(
  cacheStore: CacheStore,
  changes: readonly SyncChangeItem[],
  options?: {
    readonly diskFullGuard?: DiskFullGuard;
    readonly signal?: AbortSignal;
  },
): Promise<ReconcileMailBulkCacheResult> {
  if (typeof cacheStore.withTransaction !== 'function') {
    return { affectedThreadIds: [] };
  }
  const guard = options?.diskFullGuard;
  const signal = options?.signal;
  const shouldStop = (): boolean => Boolean(guard?.isDiskFull() || signal?.aborted);
  const runGuarded = <T>(op: () => Promise<T>) =>
    guard ? guard.run(op) : runWithDiskFullGuard(op);

  if (shouldStop()) {
    return { affectedThreadIds: [] };
  }

  const messageIdsToDelete: string[] = [];
  const threadIdsToDelete: string[] = [];
  const folderIdsToDelete: string[] = [];
  const accountIdsToDelete: string[] = [];
  const affectedThreadIds = new Set<string>();

  for (const change of changes) {
    if (change.pillar.trim().toLowerCase() !== 'mail') {
      continue;
    }
    const op = change.op.trim().toLowerCase();
    if (op !== 'delete') {
      continue;
    }
    const id = change.resource_id.trim();
    if (!id) {
      continue;
    }
    const resourceType = change.resource_type.trim().toLowerCase();
    if (isMailMessageResourceType(resourceType, id)) {
      messageIdsToDelete.push(id);
    } else if (isMailConversationResourceType(resourceType, id)) {
      threadIdsToDelete.push(id);
    } else if (isMailFolderResourceType(resourceType, id)) {
      folderIdsToDelete.push(id);
    } else if (isMailAccountResourceType(resourceType, id)) {
      accountIdsToDelete.push(id);
    }
  }

  if (messageIdsToDelete.length > 0 && !shouldStop()) {
    // Capture parent thread IDs BEFORE deleting the message rows so empty threads
    // disappear immediately offline and multi-message threads reconcile cleanly.
    const touchedThreads = new Set<string>();
    const deletedMsgSet = new Set(messageIdsToDelete);
    for (const msgId of messageIdsToDelete) {
      if (shouldStop()) {
        return { affectedThreadIds: [...affectedThreadIds] };
      }
      const cachedMsg = await getCachedMailMessage(cacheStore, msgId).catch(() => null);
      if (cachedMsg?.threadId) {
        touchedThreads.add(cachedMsg.threadId);
      }
    }

    await runGuarded(() => deleteCachedMailMessages(cacheStore, messageIdsToDelete)).catch(
      () => undefined,
    );

    for (const threadId of touchedThreads) {
      if (shouldStop()) {
        return { affectedThreadIds: [...affectedThreadIds] };
      }
      const remainingMsgs = await listCachedMailMessages(cacheStore, {
        threadId,
        limit: 50,
      }).catch(() => []);
      if (remainingMsgs.length === 0) {
        await runGuarded(() => deleteCachedMailConversations(cacheStore, [threadId])).catch(
          () => undefined,
        );
      } else {
        affectedThreadIds.add(threadId);
        // Prune deleted message(s) from cached conversation detail immediately so
        // offline readers never show a deleted message while waiting to refetch.
        const cachedConv = await getCachedMailConversation<
          unknown,
          {
            readonly id: string;
            readonly account_id: string;
            readonly messages?:
              | readonly { readonly id: string; readonly folder_id?: string }[]
              | null;
            readonly [key: string]: unknown;
          }
        >(cacheStore, threadId).catch(() => null);
        if (cachedConv?.detail && Array.isArray(cachedConv.detail.messages)) {
          const filtered = cachedConv.detail.messages.filter((m) => !deletedMsgSet.has(m.id));
          if (filtered.length === 0) {
            await runGuarded(() => deleteCachedMailConversations(cacheStore, [threadId])).catch(
              () => undefined,
            );
          } else if (filtered.length !== cachedConv.detail.messages.length) {
            const folderIds = Array.from(
              new Set(
                filtered
                  .map((m) => m.folder_id)
                  .filter((fid): fid is string => Boolean(fid && fid.trim())),
              ),
            );
            const { views: _staleViews, ...detailWithoutStaleViews } = cachedConv.detail;
            await runGuarded(() =>
              upsertCachedMailConversations(cacheStore, [
                {
                  threadId,
                  accountId: cachedConv.accountId,
                  primaryFolderId: folderIds[0] ?? '',
                  folderIds,
                  mergeFolderIds: false,
                  detail: { ...detailWithoutStaleViews, messages: filtered },
                },
              ]),
            ).catch(() => undefined);
          }
        }
      }
    }
  }
  if (threadIdsToDelete.length > 0 && !shouldStop()) {
    await runGuarded(() => deleteCachedMailConversations(cacheStore, threadIdsToDelete)).catch(
      () => undefined,
    );
    for (const threadId of threadIdsToDelete) {
      if (shouldStop()) {
        return { affectedThreadIds: [...affectedThreadIds] };
      }
      affectedThreadIds.delete(threadId);
      await runGuarded(() => deleteCachedMailMessagesByThread(cacheStore, threadId)).catch(
        () => undefined,
      );
    }
  }
  for (const folderId of folderIdsToDelete) {
    if (shouldStop()) {
      return { affectedThreadIds: [...affectedThreadIds] };
    }
    await runGuarded(() => deleteCachedMailConversationsByFolder(cacheStore, folderId)).catch(
      () => undefined,
    );
    if (shouldStop()) {
      return { affectedThreadIds: [...affectedThreadIds] };
    }
    await runGuarded(() => deleteCachedMailMessagesByFolder(cacheStore, folderId)).catch(
      () => undefined,
    );
  }
  for (const accountId of accountIdsToDelete) {
    if (shouldStop()) {
      return { affectedThreadIds: [...affectedThreadIds] };
    }
    await runGuarded(() => deleteCachedMailConversationsByAccount(cacheStore, accountId)).catch(
      () => undefined,
    );
    if (shouldStop()) {
      return { affectedThreadIds: [...affectedThreadIds] };
    }
    await runGuarded(() => deleteCachedMailMessagesByAccount(cacheStore, accountId)).catch(
      () => undefined,
    );
  }

  return { affectedThreadIds: [...affectedThreadIds] };
}

export interface QuietInactiveMailRefreshInput {
  readonly threadIds: readonly string[];
  readonly messageIds: readonly string[];
  readonly signal: AbortSignal;
}

export interface CreateMailCacheInvalidationRegistryOptions {
  /**
   * Legacy fallback `CacheStore` used to reconcile Mail delete tombstones only
   * when `invalidateQueriesForChanges` runs without `options.stores` and
   * `reconcileViaStores` is not `true`.
   */
  readonly cacheStore?: CacheStore;
  /**
   * When `true`, skips per-change `reconcileMailBulkCacheForSyncChanges` so
   * `stores.reconcileSyncChanges` owns Mail bulk reconciliation once per batch
   * and delivers `mailAffectedThreadIds` into `pendingThreadIds` before quiet
   * Mail refresh runs (`#1696`).
   */
  readonly reconcileViaStores?: boolean;
  /**
   * Returns `true` when the Mail screen is currently focused, in which case active
   * TanStack Query invalidation already refreshes the visible Mail view and quiet
   * inactive refresh skips. Defaults to `isMailTabFocused()`.
   */
  readonly isMailTabActive?: (queryClient: QueryClient) => boolean;
  /**
   * Optional gate to skip quiet foreground refresh (e.g. while app is backgrounded,
   * where background refresh's own `read_prefetch` step handles Mail prefetch, or
   * when Low Power Mode / low unplugged battery defers inactive heavy backfills).
   */
  readonly shouldRunQuietRefresh?: (pillar: 'mail') => boolean | Promise<boolean>;
  readonly onInactiveMailRefresh: (input: QuietInactiveMailRefreshInput) => Promise<void>;
}

export interface MailCacheInvalidationHandle {
  readonly registry: SyncPillarInvalidationRegistry;
  /** Awaits all currently queued/running quiet inactive Mail cache refreshes. */
  waitForIdle(): Promise<void>;
  /** Aborts any in-flight quiet Mail cache refresh and ignores further deltas. */
  dispose(): void;
}

function defaultIsMailTabActive(): boolean {
  return isMailTabFocused();
}

/**
 * Builds a Mail `SyncPillarInvalidationRegistry` that:
 * 1. Preserves default `['mail']` query invalidation,
 * 2. Receives `mailAffectedThreadIds` from `stores.reconcileSyncChanges` into
 *    `pendingThreadIds` before quiet Mail refresh runs (falling back to legacy
 *    `reconcileMailBulkCacheForSyncChanges` only when invoked without `stores`), and
 * 3. Coalesces Mail deltas arriving while Mail is inactive into at most one active
 *    plus one pending quiet refresh of folders, counts, Inbox, and changed threads/messages (#1322).
 */
export function createMailCacheInvalidationRegistry(
  options: CreateMailCacheInvalidationRegistryOptions,
): MailCacheInvalidationHandle {
  const { cacheStore, onInactiveMailRefresh } = options;
  const reconcileViaStores = Boolean(options.reconcileViaStores);
  const isMailTabActive = options.isMailTabActive ?? defaultIsMailTabActive;
  const shouldRunQuietRefresh = options.shouldRunQuietRefresh ?? (() => true);

  let disposed = false;
  let scheduled = false;
  let inFlight = false;
  let pendingQueryClient: QueryClient | null = null;
  let batchQueryClient: QueryClient | null = null;
  let pendingRefresh = false;
  let pendingReconcileCount = 0;
  let pendingStoreReconcileBatches = 0;
  const pendingThreadIds = new Set<string>();
  const pendingMessageIds = new Set<string>();
  const reconcileIdleWaiters = new Set<() => void>();
  let activeController: AbortController | null = null;
  let activeRun: Promise<void> = Promise.resolve();

  const notifyReconcileIdleWaiters = (): void => {
    if (pendingReconcileCount > 0 && !disposed) {
      return;
    }
    for (const resolve of [...reconcileIdleWaiters]) {
      reconcileIdleWaiters.delete(resolve);
      resolve();
    }
  };

  const drainPending = async (): Promise<void> => {
    if (inFlight || disposed) {
      return;
    }
    inFlight = true;
    try {
      while (!disposed && pendingRefresh && pendingReconcileCount === 0 && pendingQueryClient) {
        const qc = pendingQueryClient;
        const threadIds = [...pendingThreadIds];
        const messageIds = [...pendingMessageIds];
        pendingRefresh = false;
        pendingThreadIds.clear();
        pendingMessageIds.clear();

        if (isMailTabActive(qc) || !(await shouldRunQuietRefresh('mail')) || disposed) {
          continue;
        }

        const controller = new AbortController();
        activeController = controller;
        try {
          await onInactiveMailRefresh({
            threadIds,
            messageIds,
            signal: controller.signal,
          });
        } catch {
          // Quiet inactive-tab cache refresh is best-effort and never breaks catch-up.
        } finally {
          if (activeController === controller) {
            activeController = null;
          }
        }
      }
    } finally {
      inFlight = false;
    }
  };

  const scheduleFlush = () => {
    if (scheduled || disposed) {
      return;
    }
    scheduled = true;
    activeRun = activeRun.then(async () => {
      scheduled = false;
      if (pendingReconcileCount > 0) {
        return;
      }
      await drainPending();
    });
  };

  const batchConsumer: BatchReconcileConsumer = {
    beginBatch(queryClient) {
      if (disposed) {
        return;
      }
      batchQueryClient = queryClient;
      pendingStoreReconcileBatches += 1;
      pendingReconcileCount += 1;
    },
    onReconcileComplete(result) {
      if (!disposed && result && result.mailAffectedThreadIds.length > 0) {
        for (const threadId of result.mailAffectedThreadIds) {
          if (threadId) {
            pendingThreadIds.add(threadId);
          }
        }
        if (batchQueryClient && !pendingQueryClient) {
          pendingQueryClient = batchQueryClient;
        }
        pendingRefresh = true;
      }
      if (pendingStoreReconcileBatches > 0) {
        pendingStoreReconcileBatches -= 1;
      }
      if (pendingReconcileCount > 0) {
        pendingReconcileCount -= 1;
      }
      if (pendingReconcileCount === 0 && pendingRefresh && !disposed) {
        scheduleFlush();
      }
      notifyReconcileIdleWaiters();
    },
  };

  const handleMailChange: SyncPillarInvalidator = async (queryClient, change) => {
    invalidateDefaultQueriesForChange(queryClient, change);
    if (disposed) {
      return;
    }

    const op = change.op.trim().toLowerCase();
    const id = change.resource_id.trim();
    const resourceType = change.resource_type.trim().toLowerCase();
    if (op !== 'delete' && id) {
      if (isMailMessageResourceType(resourceType, id)) {
        pendingMessageIds.add(id);
      } else if (isMailConversationResourceType(resourceType, id)) {
        pendingThreadIds.add(id);
      }
    }

    pendingQueryClient = queryClient;
    pendingRefresh = true;

    if (pendingStoreReconcileBatches > 0 || reconcileViaStores || !cacheStore) {
      if (pendingReconcileCount === 0 && pendingRefresh && !disposed) {
        scheduleFlush();
      }
      return;
    }

    pendingReconcileCount += 1;
    try {
      const reconciled = await reconcileMailBulkCacheForSyncChanges(cacheStore, [change]);
      for (const threadId of reconciled.affectedThreadIds) {
        pendingThreadIds.add(threadId);
      }
    } finally {
      pendingReconcileCount -= 1;
      if (pendingReconcileCount === 0 && pendingRefresh && !disposed) {
        scheduleFlush();
      }
      notifyReconcileIdleWaiters();
    }
  };

  const registry: RegistryWithBatchConsumers = {
    mail: handleMailChange,
  };
  Object.defineProperty(registry, BATCH_RECONCILE_CONSUMERS, {
    value: [batchConsumer],
    enumerable: false,
    configurable: false,
    writable: false,
  });

  return {
    registry,
    async waitForIdle(): Promise<void> {
      for (;;) {
        if (pendingReconcileCount > 0 && !disposed) {
          await new Promise<void>((resolve) => {
            reconcileIdleWaiters.add(resolve);
          });
          continue;
        }
        const previous = activeRun;
        await activeRun;
        if (activeRun === previous && (pendingReconcileCount === 0 || disposed)) {
          return;
        }
      }
    },
    dispose(): void {
      disposed = true;
      pendingRefresh = false;
      pendingThreadIds.clear();
      pendingMessageIds.clear();
      activeController?.abort();
      activeController = null;
      notifyReconcileIdleWaiters();
    },
  };
}

export interface InactiveTabRefreshContext {
  readonly pillar: string;
  readonly changes: readonly SyncChangeItem[];
  readonly queryClient: QueryClient;
  readonly signal: AbortSignal;
}

export interface InactiveTabPillarRegistration {
  /**
   * Optional immediate local-cache reconciliation (e.g. delete tombstones) that
   * runs on every delta even when the tab IS active, before any quiet inactive
   * refresh runs. Returning `false` skips scheduling a quiet refresh for this
   * change; any other return value schedules a quiet refresh while inactive.
   */
  readonly reconcile?: (
    change: SyncChangeItem,
    queryClient: QueryClient,
  ) => void | boolean | Promise<void | boolean>;
  /**
   * Returns `true` when this pillar's tab is currently focused/active (in which
   * case TanStack Query invalidation already refreshes the visible UI and quiet
   * inactive refresh skips). Defaults to `isTabFocused(pillar)`.
   */
  readonly isTabActive?: (queryClient: QueryClient) => boolean;
  /**
   * Refreshes the inactive tab's baseline local cache using the coalesced batch
   * of delta changes that arrived since the previous run.
   */
  readonly refresh: (ctx: InactiveTabRefreshContext) => Promise<void>;
}

export interface CreateInactiveTabInvalidationRegistryOptions {
  /**
   * Optional global gate to skip quiet foreground refresh (for example while the
   * app is backgrounded, where background refresh's own `read_prefetch` runs, or
   * when Low Power Mode / low unplugged battery defers inactive heavy backfills).
   */
  readonly shouldRunQuietRefresh?: (pillar: string) => boolean | Promise<boolean>;
  /** Initial per-pillar registrations (e.g. `calendar`, `contacts`, `tasks`, `drive`, `notes`). */
  readonly pillars?: Readonly<Record<string, InactiveTabPillarRegistration>>;
}

export interface InactiveTabInvalidationRegistryHandle {
  /**
   * Registers (or replaces) a pillar's quiet inactive-tab fetcher and optional
   * immediate cache reconciler. Returns an unregister callback.
   *
   * Downstream pillars (Drive `#1327`, Notes `#1331`) plug into foreground delta
   * catch-up through this registry without further edits to `invalidation.ts`.
   */
  register(pillar: string, registration: InactiveTabPillarRegistration): () => void;
  /** Live `SyncPillarInvalidationRegistry` reflecting all currently registered pillars. */
  readonly registry: SyncPillarInvalidationRegistry;
  /** Awaits all currently queued/running quiet refreshes (for one pillar or all pillars). */
  waitForIdle(pillar?: string): Promise<void>;
  /** Aborts every in-flight quiet refresh and ignores further deltas. */
  dispose(): void;
}

interface PillarCoalescerState {
  readonly pillar: string;
  registration: InactiveTabPillarRegistration;
  disposed: boolean;
  scheduled: boolean;
  inFlight: boolean;
  pendingRefresh: boolean;
  pendingReconcileCount: number;
  readonly inFlightReconciles: Set<Promise<void>>;
  pendingQueryClient: QueryClient | null;
  pendingChanges: SyncChangeItem[];
  activeController: AbortController | null;
  activeRun: Promise<void>;
}

/**
 * Builds a pluggable multi-pillar inactive-tab invalidation registry (#1326).
 *
 * For every registered pillar (`calendar`, `contacts`, `tasks`, `drive`, `notes`, ...):
 * 1. Preserves default TanStack Query invalidations (`invalidateDefaultQueriesForChange`),
 * 2. Runs optional immediate cache reconciliation (`reconcile`, e.g. delete tombstones),
 * 3. Coalesces deltas arriving while that tab is inactive into at most one active
 *    plus one pending quiet refresh per pillar (never blocking delta catch-up or
 *    other pillars, and cancelling cleanly on `dispose()`).
 */
export function createInactiveTabInvalidationRegistry(
  options: CreateInactiveTabInvalidationRegistryOptions = {},
): InactiveTabInvalidationRegistryHandle {
  const shouldRunQuietRefresh = options.shouldRunQuietRefresh ?? (() => true);
  let registryDisposed = false;

  const states = new Map<string, PillarCoalescerState>();
  const registryRecord: Record<string, SyncPillarInvalidator> = {};

  const drainPillar = async (state: PillarCoalescerState): Promise<void> => {
    if (state.inFlight || state.disposed || registryDisposed) {
      return;
    }
    state.inFlight = true;
    try {
      while (
        !state.disposed &&
        !registryDisposed &&
        state.pendingRefresh &&
        state.pendingReconcileCount === 0 &&
        state.pendingQueryClient
      ) {
        const qc = state.pendingQueryClient;
        const batch = state.pendingChanges;
        state.pendingRefresh = false;
        state.pendingChanges = [];

        const isActive = state.registration.isTabActive
          ? state.registration.isTabActive(qc)
          : isPillarVisibleOnScreen(state.pillar);
        if (
          isActive ||
          !(await shouldRunQuietRefresh(state.pillar)) ||
          state.disposed ||
          registryDisposed
        ) {
          continue;
        }

        const controller = new AbortController();
        state.activeController = controller;
        try {
          await state.registration.refresh({
            pillar: state.pillar,
            changes: batch,
            queryClient: qc,
            signal: controller.signal,
          });
        } catch {
          // Quiet inactive-tab refresh is best-effort and never breaks catch-up.
        } finally {
          if (state.activeController === controller) {
            state.activeController = null;
          }
        }
      }
    } finally {
      state.inFlight = false;
    }
  };

  const schedulePillarFlush = (state: PillarCoalescerState) => {
    if (state.scheduled || state.disposed || registryDisposed) {
      return;
    }
    state.scheduled = true;
    state.activeRun = state.activeRun.then(async () => {
      state.scheduled = false;
      if (state.pendingReconcileCount > 0) {
        return;
      }
      await drainPillar(state);
    });
  };

  const disposePillarState = (state: PillarCoalescerState) => {
    state.disposed = true;
    state.pendingRefresh = false;
    state.pendingChanges = [];
    state.activeController?.abort();
    state.activeController = null;
  };

  const register = (
    rawPillar: string,
    registration: InactiveTabPillarRegistration,
  ): (() => void) => {
    const pillar = normalizePillarKey(rawPillar);
    if (!pillar || registryDisposed) {
      return () => undefined;
    }

    const previous = states.get(pillar);
    if (previous) {
      disposePillarState(previous);
    }

    const state: PillarCoalescerState = {
      pillar,
      registration,
      disposed: false,
      scheduled: false,
      inFlight: false,
      pendingRefresh: false,
      pendingReconcileCount: 0,
      inFlightReconciles: new Set(),
      pendingQueryClient: null,
      pendingChanges: [],
      activeController: null,
      activeRun: Promise.resolve(),
    };
    states.set(pillar, state);

    const handler: SyncPillarInvalidator = async (queryClient, change) => {
      invalidateDefaultQueriesForChange(queryClient, change);
      if (state.disposed || registryDisposed) {
        return;
      }

      state.pendingQueryClient = queryClient;
      state.pendingReconcileCount += 1;
      let shouldSchedule = true;
      const reconcileTask = (async () => {
        try {
          if (state.registration.reconcile) {
            const outcome = await state.registration.reconcile(change, queryClient);
            if (outcome === false) {
              shouldSchedule = false;
            }
          }
        } catch {
          // Reconciliation is best-effort and never breaks catch-up.
        } finally {
          if (shouldSchedule && !state.disposed && !registryDisposed) {
            state.pendingChanges.push(change);
            state.pendingRefresh = true;
          }
          state.pendingReconcileCount -= 1;
          if (
            state.pendingReconcileCount === 0 &&
            state.pendingRefresh &&
            !state.disposed &&
            !registryDisposed
          ) {
            schedulePillarFlush(state);
          }
        }
      })();
      state.inFlightReconciles.add(reconcileTask);
      try {
        await reconcileTask;
      } finally {
        state.inFlightReconciles.delete(reconcileTask);
      }
    };

    registryRecord[pillar] = handler;

    return () => {
      if (states.get(pillar) === state) {
        disposePillarState(state);
        states.delete(pillar);
        delete registryRecord[pillar];
      }
    };
  };

  if (options.pillars) {
    for (const [pillar, reg] of Object.entries(options.pillars)) {
      register(pillar, reg);
    }
  }

  const awaitPillarIdle = async (state: PillarCoalescerState): Promise<void> => {
    for (;;) {
      if (state.inFlightReconciles.size > 0) {
        await Promise.all([...state.inFlightReconciles]);
        continue;
      }
      const run = state.activeRun;
      await run;
      if (state.activeRun === run && state.inFlightReconciles.size === 0) {
        return;
      }
    }
  };

  return {
    register,
    registry: registryRecord,
    async waitForIdle(rawPillar?: string): Promise<void> {
      if (rawPillar !== undefined) {
        const state = states.get(normalizePillarKey(rawPillar));
        if (!state) {
          return;
        }
        await awaitPillarIdle(state);
        return;
      }

      for (const state of [...states.values()]) {
        await awaitPillarIdle(state);
      }
    },
    dispose(): void {
      registryDisposed = true;
      for (const state of states.values()) {
        disposePillarState(state);
      }
      states.clear();
      for (const key of Object.keys(registryRecord)) {
        delete registryRecord[key];
      }
    },
  };
}

/**
 * Composes multiple pillar invalidation registries so separate features (e.g.
 * preferences sync, offline FTS5 search index reconciliation, and dynamically
 * registered inactive-tab fetchers) can subscribe cleanly without overwriting
 * each other. Looks up handlers dynamically at call time so late `.register()`
 * calls on a live `InactiveTabInvalidationRegistryHandle` take effect immediately.
 */
export function composeInvalidationRegistries(
  ...registries: readonly (SyncPillarInvalidationRegistry | undefined)[]
): SyncPillarInvalidationRegistry {
  const sources = registries.filter((registry): registry is SyncPillarInvalidationRegistry =>
    Boolean(registry),
  );

  const collectHandlersForPillar = (rawKey: string): SyncPillarInvalidator[] => {
    const normalized = rawKey.trim().toLowerCase();
    if (!normalized) {
      return [];
    }
    const handlers: SyncPillarInvalidator[] = [];
    for (const source of sources) {
      if (Object.hasOwn(source, normalized)) {
        const handler = source[normalized];
        if (typeof handler === 'function') {
          handlers.push(handler);
        }
        continue;
      }
      for (const [k, handler] of Object.entries(source)) {
        if (k.trim().toLowerCase() === normalized && typeof handler === 'function') {
          handlers.push(handler);
        }
      }
    }
    return handlers;
  };

  const collectKeys = (): string[] => {
    const keys = new Set<string>();
    for (const source of sources) {
      for (const k of Object.keys(source)) {
        const normalized = k.trim().toLowerCase();
        if (normalized) {
          keys.add(normalized);
        }
      }
    }
    return [...keys];
  };

  const resolveComposedHandler = (prop: string): SyncPillarInvalidator | undefined => {
    const handlers = collectHandlersForPillar(prop);
    if (handlers.length === 0) {
      return undefined;
    }
    if (handlers.length === 1) {
      return handlers[0];
    }
    return async (queryClient, change) => {
      for (const handler of handlers) {
        await handler(queryClient, change);
      }
    };
  };

  return new Proxy({} as Record<string, SyncPillarInvalidator>, {
    get(_target, prop) {
      if (prop === BATCH_RECONCILE_CONSUMERS) {
        const consumers: BatchReconcileConsumer[] = [];
        for (const source of sources) {
          for (const consumer of getBatchReconcileConsumers(source)) {
            consumers.push(consumer);
          }
        }
        return consumers;
      }
      if (typeof prop !== 'string') {
        return undefined;
      }
      return resolveComposedHandler(prop);
    },
    has(_target, prop) {
      return typeof prop === 'string' && collectHandlersForPillar(prop).length > 0;
    },
    ownKeys() {
      return collectKeys();
    },
    getOwnPropertyDescriptor(_target, prop) {
      if (typeof prop !== 'string') {
        return undefined;
      }
      const value = resolveComposedHandler(prop);
      if (!value) {
        return undefined;
      }
      return {
        configurable: true,
        enumerable: true,
        writable: false,
        value,
      };
    },
  });
}

function isCoalesceableQueryKeyInvalidation(
  filters: unknown,
  options: unknown,
): filters is {
  readonly queryKey: QueryKey;
  readonly refetchType?: SplitInvalidationRefetchType;
} {
  if (options !== undefined || !filters || typeof filters !== 'object') {
    return false;
  }
  const record = filters as Record<string, unknown>;
  if (!Array.isArray(record.queryKey)) {
    return false;
  }
  const keys = Object.keys(record);
  if (keys.length === 1 && keys[0] === 'queryKey') {
    return true;
  }
  return (
    keys.length === 2 &&
    keys.includes('queryKey') &&
    keys.includes('refetchType') &&
    (record.refetchType === 'active' ||
      record.refetchType === 'none' ||
      record.refetchType === undefined)
  );
}

/**
 * Invalidates affected TanStack Query keys for a batch of ordered delta changes
 * (from `/api/v1/sync/changes` or SSE `item.changed`) and reconciles local
 * offline caches.
 *
 * When `options.stores` is provided:
 * 1. Calls `options.stores.markSyncTombstones(changes)` synchronously **before**
 *    custom handlers or `flushRecordedKeys()` trigger any active TanStack Query
 *    refetches, fencing stale in-flight fetches without dropping post-fence
 *    refetches.
 * 2. Invokes `options.stores.reconcileSyncChanges(changes, { tombstoneMark,
 *    expectedGeneration, signal })` **once** for the entire batch and delivers
 *    any `mailAffectedThreadIds` to composed Mail invalidation consumers before
 *    quiet inactive-tab Mail refresh flushes.
 *
 * Falls back to `reconcileSearchIndexForSyncChanges(options.cacheStore, changes)`
 * only when `options.stores` is omitted.
 *
 * Splits focused vs. inactive tab invalidations: focused-tab keys use
 * `refetchType: 'active'` while inactive mounted-tab keys use `refetchType: 'none'`
 * (reconciled by coalesced quiet background refreshers or on tab focus).
 *
 * Deduplicates simple `{ queryKey, refetchType? }` invalidations across the entire
 * batch — including those triggered by `customRegistry` handlers — so a large
 * catch-up page (e.g. 200 items) invalidates each affected query prefix once rather
 * than aborting and re-firing active queries hundreds of times in a tight loop.
 *
 * Marks queries stale synchronously and triggers active refetches without awaiting
 * network refetch completion so slow or failing screens never block catch-up
 * pagination, cursor persistence, or opening the foreground SSE stream.
 *
 * @returns `{ reconcileResult }` containing the `ReconcileSyncChangesResult`
 *   returned by `options.stores.reconcileSyncChanges`, or `null` when
 *   `changes` is empty or `options.stores` was not provided.
 */
export async function invalidateQueriesForChanges(
  queryClient: QueryClient,
  changes: readonly SyncChangeItem[],
  customRegistry?: SyncPillarInvalidationRegistry,
  options?: InvalidateQueriesForChangesOptions,
): Promise<InvalidateQueriesForChangesResult> {
  if (changes.length === 0) {
    return { reconcileResult: null };
  }

  // Synchronously fence delete/trash tombstones BEFORE custom handlers or
  // `flushRecordedKeys()` trigger any active TanStack Query refetches so stale
  // in-flight fetches cannot resurrect deleted rows while post-fence refetches
  // proceed cleanly (#1696).
  const stores = options?.stores;
  const tombstoneMark = stores ? stores.markSyncTombstones(changes) : undefined;
  const batchConsumers = stores ? getBatchReconcileConsumers(customRegistry) : [];
  for (const consumer of batchConsumers) {
    consumer.beginBatch(queryClient);
  }

  let batchConsumersNotified = false;
  const notifyBatchConsumersComplete = (result: ReconcileSyncChangesResult | null): void => {
    if (batchConsumersNotified) {
      return;
    }
    batchConsumersNotified = true;
    for (const consumer of batchConsumers) {
      consumer.onReconcileComplete(result);
    }
  };

  let reconcileResult: ReconcileSyncChangesResult | null = null;

  try {
    const keysToInvalidate = new Map<
      string,
      { readonly queryKey: QueryKey; refetchType: SplitInvalidationRefetchType | undefined }
    >();
    const flushedKeys = new Map<string, SplitInvalidationRefetchType | undefined>();
    const recordKey = (key: QueryKey, explicitRefetchType?: SplitInvalidationRefetchType) => {
      const serialized = JSON.stringify(key);
      const resolvedRefetchType = explicitRefetchType ?? resolveRefetchTypeForQueryKey(key);
      if (flushedKeys.has(serialized)) {
        const prevFlushed = flushedKeys.get(serialized);
        if (prevFlushed === 'none' && resolvedRefetchType !== 'none') {
          keysToInvalidate.set(serialized, { queryKey: key, refetchType: resolvedRefetchType });
        }
        return;
      }
      const existing = keysToInvalidate.get(serialized);
      if (!existing) {
        keysToInvalidate.set(serialized, { queryKey: key, refetchType: resolvedRefetchType });
      } else if (existing.refetchType === 'none' && resolvedRefetchType !== 'none') {
        existing.refetchType = resolvedRefetchType;
      }
    };
    const flushRecordedKeys = () => {
      for (const [serialized, entry] of keysToInvalidate.entries()) {
        flushedKeys.set(serialized, entry.refetchType);
        if (entry.refetchType !== undefined) {
          void queryClient.invalidateQueries({
            queryKey: entry.queryKey,
            refetchType: entry.refetchType,
          });
          if (
            entry.refetchType === 'none' &&
            entry.queryKey.length === 1 &&
            typeof entry.queryKey[0] === 'string' &&
            entry.queryKey[0].trim().toLowerCase() === 'tasks'
          ) {
            void queryClient.invalidateQueries({
              queryKey: ['tasks', 'counts'],
              refetchType: 'active',
            });
          }
        } else {
          void queryClient.invalidateQueries({ queryKey: entry.queryKey });
        }
      }
      keysToInvalidate.clear();
    };

    // Coalesce simple `{ queryKey, refetchType? }` invalidations invoked inside per-pillar
    // custom handlers (e.g. `invalidateDefaultQueriesForChange`) across the batch.
    const batchQueryClient: QueryClient = customRegistry
      ? new Proxy(queryClient, {
          get(target, prop, receiver) {
            if (prop === 'invalidateQueries') {
              return (
                filters?: Parameters<QueryClient['invalidateQueries']>[0],
                invalidateOptions?: Parameters<QueryClient['invalidateQueries']>[1],
              ) => {
                if (isCoalesceableQueryKeyInvalidation(filters, invalidateOptions)) {
                  recordKey(filters.queryKey, filters.refetchType);
                  return Promise.resolve();
                }
                return target.invalidateQueries(filters, invalidateOptions);
              };
            }
            const value = Reflect.get(target, prop, receiver);
            return typeof value === 'function' ? value.bind(target) : value;
          },
        })
      : queryClient;

    const customTasks: Promise<void>[] = [];

    for (const change of changes) {
      const pillar = change.pillar.trim().toLowerCase();
      const customHandler =
        customRegistry && Object.hasOwn(customRegistry, pillar)
          ? customRegistry[pillar]
          : undefined;
      if (customHandler) {
        customTasks.push(Promise.resolve(customHandler(batchQueryClient, change)));
        continue;
      }

      evictContactPhotoCacheForChange(change);
      for (const key of defaultQueryKeysForChange(change)) {
        recordKey(key);
      }
    }

    flushRecordedKeys();

    if (stores) {
      reconcileResult = await stores.reconcileSyncChanges(changes, {
        ...(tombstoneMark ? { tombstoneMark } : {}),
        ...(options?.expectedGeneration !== undefined
          ? { expectedGeneration: options.expectedGeneration }
          : {}),
        ...(options?.signal ? { signal: options.signal } : {}),
      });
    } else if (options?.cacheStore) {
      await reconcileSearchIndexForSyncChanges(options.cacheStore, changes);
    }

    if (customTasks.length > 0) {
      await Promise.all(customTasks);
      flushRecordedKeys();
    }

    if (stores) {
      notifyBatchConsumersComplete(reconcileResult);
    }
  } finally {
    if (stores) {
      notifyBatchConsumersComplete(reconcileResult);
    }
  }

  return { reconcileResult };
}

/**
 * Invalidates queries affected by operational SSE events (`sync.status`,
 * `job.updated`, `preview.ready`, `mail.counts_updated`).
 */
export function invalidateQueriesForOperationalEvent(
  queryClient: QueryClient,
  eventName: string,
  payload: Readonly<Record<string, unknown>> | null,
): void {
  switch (eventName) {
    case 'job.updated':
      void queryClient.invalidateQueries({ queryKey: ['jobs'] });
      return;
    case 'preview.ready':
      invalidateQueryKeyForTabFocus(queryClient, ['drive']);
      return;
    case 'mail.counts_updated':
      if (focusedTabsByPillar.size > 0 && !isTabFocused('mail')) {
        // Keep shell unread badges fresh without refetching hidden Mail lists.
        void queryClient.invalidateQueries({ queryKey: ['mail'], refetchType: 'none' });
        void queryClient.invalidateQueries({
          queryKey: ['mail', 'folders'],
          refetchType: 'active',
        });
        return;
      }
      invalidateQueryKeyForTabFocus(queryClient, ['mail']);
      return;
    case 'sync.status': {
      const pillar = typeof payload?.pillar === 'string' ? payload.pillar.trim().toLowerCase() : '';
      if (pillar) {
        const keys = defaultQueryKeysForChange({
          seq: 0,
          pillar,
          resource_type: '',
          resource_id: '',
          op: 'upsert',
        });
        for (const queryKey of keys) {
          invalidateQueryKeyForTabFocus(queryClient, queryKey);
        }
      }
      return;
    }
    default:
      return;
  }
}

/**
 * Marks all cached TanStack Query entries stale after a `410` cache-only rebuild
 * or `resync.required` signal without blocking on active refetch completion.
 * When tab focus state is tracked, only the focused tab (and non-tab queries)
 * refetches immediately; hidden tabs stay quiet (`refetchType: 'none'`).
 */
export function invalidateAllSyncQueries(queryClient: QueryClient): void {
  if (focusedTabsByPillar.size === 0) {
    void queryClient.invalidateQueries();
    return;
  }
  void queryClient.invalidateQueries({
    refetchType: 'active',
    predicate: (query) => {
      const pillar = getTabPillarForQueryKey(query.queryKey);
      return pillar === null || isPillarVisibleOnScreen(pillar);
    },
  });
  void queryClient.invalidateQueries({
    refetchType: 'none',
    predicate: (query) => {
      const pillar = getTabPillarForQueryKey(query.queryKey);
      return pillar !== null && !isPillarVisibleOnScreen(pillar);
    },
  });
}
