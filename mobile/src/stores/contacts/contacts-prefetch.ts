import {
  isAPIError,
  requireData,
  type components,
  type OutpostApiClient,
} from '@outpost/api-client';

import {
  normalizeCapabilities,
  supportsUnifiedContacts,
  type CapabilitySource,
} from '../../auth/capabilities';
import {
  CONTACTS_PAGE_SIZE,
  resolveDefaultContactsScope,
  type AddressBook,
  type ContactDetailResult,
  type ContactPageResult,
  type ContactsIndex,
  type ContactSort,
  type ContactSummary,
  type GroupSummary,
} from '../../contacts';
import type { AppTooOldDetails } from '../../core/contracts';
import { parseAppTooOld } from '../../core/http';
import { isDiskFullError, type DiskFullGuard } from '../../storage/disk-full';
import { createLinkedAbortSignal } from '../core/index';
import {
  reconcileObservedContactsInStore,
  setGroupMembersInStore,
  type ContactsProjectionsReconcileDeps,
} from './contacts-projections-reconcile';
import {
  dedupeIds,
  fetchAddressBooksInStore,
  fetchContactDetailInStore,
  fetchContactsIndexInStore,
  fetchContactsPageInStore,
  fetchGroupsInStore,
  nullableText,
  readContactFromStore,
  type ContactsActiveScope,
  type ContactsReadFetchDeps,
  type ContactsStoreApiClientMode,
} from './contacts-read-fetch';

export const CONTACTS_FULL_BUDGET_MAX_PAGES = 50;
export const CONTACTS_SHORT_BUDGET_MAX_PAGES = 2;
export const MAX_DELTA_CONTACT_DETAIL_FETCHES = 10;
export const DEFAULT_CONTACT_DETAIL_CONCURRENCY = 6;

export type ContactsPrefetchBudget = 'short' | 'full';

export type ContactsBackgroundPrefetchStatus =
  | 'completed'
  | 'unauthorized'
  | 'app_too_old'
  | 'disk_full'
  | 'aborted'
  | 'stale_generation'
  | 'failed';

/**
 * Incremental step payload emitted right after each completed step of
 * `prefetchBackground` commits to SQLite so thin caller bridges can update
 * `QueryClient` and persist compact launch snapshots immediately.
 */
export type ContactsPrefetchStepEvent =
  | {
      readonly kind: 'address_books';
      readonly books: readonly AddressBook[];
      readonly latestSeq: string | null;
    }
  | {
      readonly kind: 'groups';
      readonly bookIdsKey: string;
      readonly groupsByBook: Readonly<Record<string, readonly GroupSummary[]>>;
      readonly failedBookIds: readonly string[];
      readonly latestSeq: string | null;
    }
  | {
      readonly kind: 'index';
      readonly scope: ContactsActiveScope;
      readonly scopeKey: string;
      readonly sort: ContactSort;
      readonly groupId: string | null;
      readonly index: ContactsIndex;
      readonly latestSeq: string | null;
    }
  | {
      readonly kind: 'list';
      readonly scope: ContactsActiveScope;
      readonly scopeKey: string;
      readonly sort: ContactSort;
      readonly groupId: string | null;
      readonly pages: readonly ContactPageResult[];
      readonly pageParams: readonly (string | null)[];
      readonly latestSeq: string | null;
    }
  | {
      readonly kind: 'detail';
      readonly contactId: string;
      readonly detail: ContactDetailResult;
      readonly latestSeq: string | null;
    };

export interface ContactsPrefetchDeps
  extends ContactsReadFetchDeps,
    ContactsProjectionsReconcileDeps {
  readonly getCapabilities?: () => CapabilitySource;
}

export interface ContactsBackgroundPrefetchOptions {
  /** `'short'` daytime burst vs. `'full'` periodic sweep (defaults to `'full'`). */
  readonly budget?: ContactsPrefetchBudget;
  /** Optional override for max pages fetched per scope (primarily for deterministic cap tests). */
  readonly maxPagesPerScope?: number;
  /**
   * Explicit capability override for unified `/api/v1/contacts` endpoints.
   * Defaults from `deps.getCapabilities()` via `supportsUnifiedContacts(...)`.
   */
  readonly hasUnifiedContacts?: boolean;
  /** Optional changed Contact IDs from quiet inactive-tab delta catch-up (capped at 10). */
  readonly targetContactIds?: readonly string[];
  /**
   * Controls whether stale un-observed Contacts are swept via `reconcileObservedContacts`
   * after complete pagination (defaults to `true` for `'full'` budget and empty books,
   * `false` for `'short'` budget with non-empty books; set `false` for fast sign-in warm-up).
   */
  readonly sweepUnobserved?: boolean;
  /**
   * Controls whether Contact Group memberships are hydrated across bulk & FTS5
   * (defaults to `budget === 'full'`; set `false` for fast sign-in warm-up).
   */
  readonly hydrateGroupMemberships?: boolean;
  /**
   * When `true` (sign-in warm-up mode), hydrates full Contact details for all
   * observed Contacts with bounded concurrency, skipping fresh ETags in memory
   * and SQLite.
   */
  readonly hydrateAllDetails?: boolean;
  /** Bounded worker concurrency for `hydrateAllDetails` (defaults to `6`). */
  readonly detailConcurrency?: number;
  /**
   * Optional fast-path check allowing caller adapters (e.g. `QueryClient`) to
   * report that an in-memory detail snapshot already matches `expectedEtag`.
   */
  readonly isDetailFreshInMemory?: (contactId: string, expectedEtag: string | null) => boolean;
  /** Incremental callback fired after each committed step (`address_books`, `groups`, `index`, `list`, `detail`). */
  readonly onStep?: (step: ContactsPrefetchStepEvent) => void | Promise<void>;
  /** Optional per-run `DiskFullGuard` (created via `core.createDiskFullGuard()` if omitted). */
  readonly diskFullGuard?: DiskFullGuard;
  readonly signal?: AbortSignal;
  /** API client lane override (defaults to `'background'`). */
  readonly client?: ContactsStoreApiClientMode;
  readonly now?: string | (() => number | string);
  readonly onAppTooOld?: (details: AppTooOldDetails) => void;
}

export interface ContactsBackgroundPrefetchResult {
  readonly status: ContactsBackgroundPrefetchStatus;
  readonly booksCount: number;
  readonly groupsCount: number;
  readonly contactsCached: number;
  readonly detailsHydrated: number;
  readonly detailsSkippedFresh: number;
  readonly stoppedOnDiskFull: boolean;
  readonly aborted: boolean;
  readonly failedSteps: readonly string[];
}

type FatalStepErrorOutcome = 'disk_full' | 'app_too_old' | 'unauthorized' | 'stopped' | null;

interface ContactsPrefetchRunContext {
  readonly diskFullGuard: DiskFullGuard;
  readonly clientMode: ContactsStoreApiClientMode;
  readonly runGeneration: number;
  readonly signal: AbortSignal | undefined;
  readonly isStaleGeneration: () => boolean;
  readonly isAborted: () => boolean;
  readonly shouldDiscardPostCommitStep: () => boolean;
  readonly shouldStop: () => boolean;
  readonly resolveBaseStatus: (failedStepsCount: number) => ContactsBackgroundPrefetchStatus;
  readonly emitStep: (step: ContactsPrefetchStepEvent) => Promise<boolean>;
  readonly classifyFatalError: (error: unknown) => FatalStepErrorOutcome;
  readonly cleanup: () => void;
}

function selectClient(
  deps: ContactsPrefetchDeps,
  mode: ContactsStoreApiClientMode,
): OutpostApiClient {
  return mode === 'background' ? deps.backgroundApiClient : deps.apiClient;
}

function resolveNowIso(now: string | (() => number | string) | undefined): string {
  if (typeof now === 'string') {
    return now;
  }
  if (typeof now === 'function') {
    const value = now();
    if (typeof value === 'string') {
      return value;
    }
    if (typeof value === 'number' && Number.isFinite(value)) {
      return new Date(value).toISOString();
    }
  }
  return new Date().toISOString();
}

function createContactsPrefetchRunContext(
  deps: ContactsPrefetchDeps,
  options: ContactsBackgroundPrefetchOptions | undefined,
): ContactsPrefetchRunContext {
  const diskFullGuard = options?.diskFullGuard ?? deps.core.createDiskFullGuard();
  const clientMode: ContactsStoreApiClientMode = options?.client ?? 'background';
  const runGeneration = deps.core.queue.captureGeneration();
  const linked = createLinkedAbortSignal(options?.signal, deps.core.teardownSignal);
  const signal = linked.signal;

  const isStaleGeneration = (): boolean => deps.core.cache.getRebuildGeneration() !== runGeneration;
  const isTeardownAborted = (): boolean => Boolean(deps.core.teardownSignal?.aborted);
  const isAborted = (): boolean => Boolean(signal?.aborted);
  const shouldDiscardPostCommitStep = (): boolean =>
    isStaleGeneration() || diskFullGuard.isDiskFull() || isTeardownAborted();
  const shouldStop = (): boolean => shouldDiscardPostCommitStep() || isAborted();

  const resolveBaseStatus = (failedStepsCount: number): ContactsBackgroundPrefetchStatus =>
    isStaleGeneration()
      ? 'stale_generation'
      : isAborted()
        ? 'aborted'
        : diskFullGuard.isDiskFull()
          ? 'disk_full'
          : failedStepsCount > 0
            ? 'failed'
            : 'completed';

  const emitStep = async (step: ContactsPrefetchStepEvent): Promise<boolean> => {
    if (!options?.onStep || shouldDiscardPostCommitStep()) {
      return !shouldDiscardPostCommitStep();
    }
    const res = await diskFullGuard.run(async () => {
      await options.onStep?.(step);
    });
    return res.ok && !shouldDiscardPostCommitStep();
  };

  const classifyFatalError = (error: unknown): FatalStepErrorOutcome => {
    if (isDiskFullError(error) || diskFullGuard.isDiskFull()) {
      return 'disk_full';
    }
    if (isAPIError(error) && error.status === 426) {
      options?.onAppTooOld?.(parseAppTooOld(error.problem));
      return 'app_too_old';
    }
    if (isAPIError(error) && error.status === 401) {
      return 'unauthorized';
    }
    if (shouldStop()) {
      return 'stopped';
    }
    return null;
  };

  return {
    diskFullGuard,
    clientMode,
    runGeneration,
    signal,
    isStaleGeneration,
    isAborted,
    shouldDiscardPostCommitStep,
    shouldStop,
    resolveBaseStatus,
    emitStep,
    classifyFatalError,
    cleanup: linked.cleanup,
  };
}

/**
 * Unified Contacts background prefetch covering:
 * - Periodic `'short'` / `'full'` background prefetch (with `reconcileObservedContacts`
 *   sweeping stale bulk + search-only rows and hydrating Contact Group memberships
 *   across bulk & FTS5 on `'full'` budget),
 * - Quiet inactive-tab delta detail refresh (`targetContactIds`, capped at 10,
 *   skipping fresh ETags and re-hydrating stale `detail.etag !== row.etag`), and
 * - Fast sign-in warm-up (`sweepUnobserved: false`, `hydrateGroupMemberships: false`,
 *   `hydrateAllDetails: true`, bounded `detailConcurrency`, `isDetailFreshInMemory`).
 */
export async function prefetchContactsBackgroundInStore(
  deps: ContactsPrefetchDeps,
  options?: ContactsBackgroundPrefetchOptions,
): Promise<ContactsBackgroundPrefetchResult> {
  const run = createContactsPrefetchRunContext(deps, options);
  const runStartedAtIso = resolveNowIso(options?.now);
  const budget: ContactsPrefetchBudget = options?.budget ?? 'full';
  const rawMaxPages =
    options?.maxPagesPerScope ??
    (budget === 'short' ? CONTACTS_SHORT_BUDGET_MAX_PAGES : CONTACTS_FULL_BUDGET_MAX_PAGES);
  const maxPagesPerScope = Number.isFinite(rawMaxPages) ? Math.max(1, Math.floor(rawMaxPages)) : 1;
  const rawConcurrency = options?.detailConcurrency ?? DEFAULT_CONTACT_DETAIL_CONCURRENCY;
  const detailConcurrency = Number.isFinite(rawConcurrency)
    ? Math.max(1, Math.floor(rawConcurrency))
    : DEFAULT_CONTACT_DETAIL_CONCURRENCY;
  const hasUnifiedContacts =
    options?.hasUnifiedContacts ??
    (deps.getCapabilities
      ? supportsUnifiedContacts(normalizeCapabilities(deps.getCapabilities()))
      : true);

  const failedSteps: string[] = [];
  let booksCount = 0;
  let groupsCount = 0;
  let contactsCached = 0;
  let detailsHydrated = 0;
  let detailsSkippedFresh = 0;

  const makeResult = (
    overrideStatus?: ContactsBackgroundPrefetchStatus,
  ): ContactsBackgroundPrefetchResult => {
    const status = overrideStatus ?? run.resolveBaseStatus(failedSteps.length);
    return {
      status,
      booksCount,
      groupsCount,
      contactsCached,
      detailsHydrated,
      detailsSkippedFresh,
      stoppedOnDiskFull: run.diskFullGuard.isDiskFull() || status === 'disk_full',
      aborted: run.isAborted(),
      failedSteps,
    };
  };

  const resultForFatal = (
    fatal: FatalStepErrorOutcome,
  ): ContactsBackgroundPrefetchResult | null => {
    if (!fatal) {
      return null;
    }
    return fatal === 'stopped' ? makeResult() : makeResult(fatal);
  };

  try {
    if (run.shouldStop()) {
      return makeResult();
    }

    // 1. Address Books (`GET /api/v1/address-books`) — raw server list drives the empty-books check.
    let books: AddressBook[] = [];
    try {
      const booksRes = await fetchAddressBooksInStore(deps, {
        client: run.clientMode,
        signal: run.signal,
        diskFullGuard: run.diskFullGuard,
        priority: 'background',
        now: resolveNowIso(options?.now),
      });
      if (run.shouldDiscardPostCommitStep()) {
        booksCount = booksRes.data.length;
        return makeResult();
      }
      if (booksRes.cacheWriteOutcome === 'failed') {
        failedSteps.push('address_books');
        return makeResult();
      }
      if (run.shouldStop()) {
        booksCount = booksRes.data.length;
        return makeResult();
      }
      books = booksRes.data;
      booksCount = books.length;
      if (booksRes.cacheCommitted) {
        if (
          !(await run.emitStep({
            kind: 'address_books',
            books,
            latestSeq: booksRes.latestSeq,
          })) ||
          run.shouldStop()
        ) {
          return makeResult();
        }
      }
    } catch (error) {
      const fatal = resultForFatal(run.classifyFatalError(error));
      if (fatal) {
        return fatal;
      }
      failedSteps.push('address_books');
      return makeResult();
    }

    // Authoritative empty Address Books response from the server (never fence-filtered):
    // clear cached groups and optionally sweep stale un-observed Contacts.
    if (books.length === 0) {
      try {
        const emptyGroupsRes = await fetchGroupsInStore(deps, [], {
          client: run.clientMode,
          signal: run.signal,
          diskFullGuard: run.diskFullGuard,
          priority: 'background',
          now: runStartedAtIso,
        });
        if (run.shouldStop()) {
          return makeResult();
        }
        if (emptyGroupsRes.cacheWriteOutcome === 'failed') {
          failedSteps.push('groups');
          return makeResult();
        }
      } catch (error) {
        const fatal = resultForFatal(run.classifyFatalError(error));
        if (fatal) {
          return fatal;
        }
        failedSteps.push('groups');
        return makeResult();
      }

      if (options?.sweepUnobserved !== false && !run.shouldStop()) {
        const reconcileRes = await reconcileObservedContactsInStore(deps, [], {
          onlyAtOrBeforeCachedAt: runStartedAtIso,
          priority: 'background',
          expectedGeneration: run.runGeneration,
          signal: run.signal,
          diskFullGuard: run.diskFullGuard,
        });
        if (reconcileRes.stoppedReason === 'disk_full' || run.diskFullGuard.isDiskFull()) {
          return makeResult('disk_full');
        }
      }
      return makeResult();
    }

    // 2. Contact Groups (`GET /api/v1/address-books/{id}/groups`) — preserves cached groups on failure/abort.
    let groupsByBook: Record<string, GroupSummary[]> = {};
    const failedGroupBookIds = new Set<string>();
    const bookIdsKey = books.map((book) => book.id).join(',');
    try {
      const groupsRes = await fetchGroupsInStore(deps, books, {
        client: run.clientMode,
        signal: run.signal,
        diskFullGuard: run.diskFullGuard,
        priority: 'background',
        now: resolveNowIso(options?.now),
      });
      if (run.shouldDiscardPostCommitStep()) {
        return makeResult();
      }
      groupsByBook = groupsRes.data.groupsByBook;
      for (const failedBookId of groupsRes.data.failedBookIds) {
        failedGroupBookIds.add(failedBookId);
      }
      if (groupsRes.data.failedBookIds.length > 0 && !run.isAborted()) {
        failedSteps.push('groups');
      } else if (groupsRes.cacheWriteOutcome === 'failed' && !run.isAborted()) {
        failedSteps.push('groups');
      }
      for (const list of Object.values(groupsByBook)) {
        groupsCount += list.length;
      }
      if (groupsRes.cacheCommitted) {
        if (
          !(await run.emitStep({
            kind: 'groups',
            bookIdsKey,
            groupsByBook,
            failedBookIds: groupsRes.data.failedBookIds,
            latestSeq: groupsRes.latestSeq,
          })) ||
          run.shouldStop()
        ) {
          return makeResult();
        }
      } else if (run.shouldStop()) {
        return makeResult();
      }
    } catch (error) {
      const fatal = resultForFatal(run.classifyFatalError(error));
      if (fatal) {
        return fatal;
      }
      if (!run.isAborted()) {
        failedSteps.push('groups');
      }
    }

    if (run.shouldStop()) {
      return makeResult();
    }

    // 3. Determine directory scopes (`all` when unified Contacts is supported with 2+ books, else per-book).
    const defaultScope = resolveDefaultContactsScope(books, hasUnifiedContacts);
    const scopesToWarm: ContactsActiveScope[] = [];
    if (defaultScope && defaultScope.kind !== 'trash') {
      scopesToWarm.push(defaultScope);
    }
    if (!defaultScope || defaultScope.kind !== 'all') {
      for (const book of books) {
        if (!scopesToWarm.some((scope) => scope.kind === 'book' && scope.bookId === book.id)) {
          scopesToWarm.push({ kind: 'book', bookId: book.id });
        }
      }
    }

    const observedIds = new Set<string>();
    const summariesById = new Map<string, ContactSummary>();
    let allScopesCompleted = true;

    for (const scope of scopesToWarm) {
      if (run.shouldStop()) {
        allScopesCompleted = false;
        break;
      }
      const scopeKey = scope.kind === 'all' ? 'all' : scope.bookId;

      // 3a. A-Z index (`sort: 'first'`, best-effort because `readIndex` derives from `contacts_cached_items`).
      try {
        const indexRes = await fetchContactsIndexInStore(deps, {
          scope,
          sort: 'first',
          client: run.clientMode,
          signal: run.signal,
          diskFullGuard: run.diskFullGuard,
          priority: 'background',
          now: resolveNowIso(options?.now),
        });
        if (run.shouldDiscardPostCommitStep()) {
          contactsCached = observedIds.size;
          return makeResult();
        }
        if (indexRes.cacheCommitted) {
          if (
            !(await run.emitStep({
              kind: 'index',
              scope,
              scopeKey,
              sort: 'first',
              groupId: null,
              index: indexRes.data,
              latestSeq: indexRes.latestSeq,
            })) ||
            run.shouldStop()
          ) {
            contactsCached = observedIds.size;
            return makeResult();
          }
        } else if (run.shouldStop()) {
          contactsCached = observedIds.size;
          return makeResult();
        }
      } catch (error) {
        contactsCached = observedIds.size;
        const fatal = resultForFatal(run.classifyFatalError(error));
        if (fatal) {
          return fatal;
        }
        // Best-effort A-Z index; directory pagination still proceeds.
      }

      if (run.shouldStop()) {
        allScopesCompleted = false;
        break;
      }

      // 3b. Paginated directory listing (`sort: 'first'`, capped at `maxPagesPerScope`).
      const committedPages: ContactPageResult[] = [];
      const committedPageParams: (string | null)[] = [];
      let lastPageSeq: string | null = null;
      let cursor: string | null = null;
      let scopeCompleted = false;

      for (let pageIndex = 0; pageIndex < maxPagesPerScope; pageIndex += 1) {
        if (run.shouldStop()) {
          break;
        }
        try {
          const pageRes = await fetchContactsPageInStore(deps, {
            scope,
            sort: 'first',
            cursor,
            direction: 'after',
            limit: CONTACTS_PAGE_SIZE,
            client: run.clientMode,
            signal: run.signal,
            diskFullGuard: run.diskFullGuard,
            priority: 'background',
            now: resolveNowIso(options?.now),
          });
          if (run.shouldDiscardPostCommitStep()) {
            contactsCached = observedIds.size;
            return makeResult();
          }
          if (pageRes.cacheWriteOutcome === 'failed') {
            failedSteps.push(`contacts:${scopeKey}`);
            break;
          }
          if (run.isAborted() && !pageRes.cacheCommitted) {
            contactsCached = observedIds.size;
            return makeResult();
          }
          // Always derive `observedIds` and `summariesById` strictly from the raw
          // server response — never from fence-filtered SQLite writes.
          for (const item of pageRes.data.items) {
            const cleanId = item.id.trim();
            if (cleanId) {
              observedIds.add(cleanId);
              summariesById.set(cleanId, item);
            }
          }
          if (pageRes.cacheCommitted) {
            committedPages.push(pageRes.data);
            committedPageParams.push(cursor);
            if (pageRes.latestSeq !== null) {
              lastPageSeq = pageRes.latestSeq;
            }
          }
          if (!pageRes.data.has_more) {
            scopeCompleted = true;
            break;
          }
          if (!pageRes.data.next_cursor || pageRes.data.next_cursor === cursor) {
            break;
          }
          cursor = pageRes.data.next_cursor;
        } catch (error) {
          contactsCached = observedIds.size;
          const fatal = resultForFatal(run.classifyFatalError(error));
          if (fatal) {
            return fatal;
          }
          if (!run.isAborted()) {
            failedSteps.push(`contacts:${scopeKey}`);
          }
          break;
        }
      }

      if (!scopeCompleted) {
        allScopesCompleted = false;
      }

      if (committedPages.length > 0 && !run.shouldStop()) {
        try {
          if (
            !(await run.emitStep({
              kind: 'list',
              scope,
              scopeKey,
              sort: 'first',
              groupId: null,
              pages: committedPages,
              pageParams: committedPageParams,
              latestSeq: lastPageSeq,
            })) ||
            run.shouldStop()
          ) {
            contactsCached = observedIds.size;
            return makeResult();
          }
        } catch (error) {
          contactsCached = observedIds.size;
          const fatal = resultForFatal(run.classifyFatalError(error));
          if (fatal) {
            return fatal;
          }
          failedSteps.push(`contacts:${scopeKey}`);
        }
      }
    }

    contactsCached = observedIds.size;

    if (run.shouldStop()) {
      return makeResult();
    }

    // 4. Sweep stale un-observed Contacts only when enabled and EVERY scope completed
    //    cleanly to `has_more: false` without hitting `maxPagesPerScope`, aborting, or failing.
    const shouldSweep = options?.sweepUnobserved ?? budget === 'full';
    if (shouldSweep && allScopesCompleted && !run.shouldStop()) {
      const reconcileRes = await reconcileObservedContactsInStore(deps, [...observedIds], {
        onlyAtOrBeforeCachedAt: runStartedAtIso,
        priority: 'background',
        expectedGeneration: run.runGeneration,
        signal: run.signal,
        diskFullGuard: run.diskFullGuard,
      });
      if (reconcileRes.stoppedReason === 'disk_full' || run.diskFullGuard.isDiskFull()) {
        return makeResult('disk_full');
      }
      if (run.shouldStop()) {
        return makeResult();
      }
      if (!reconcileRes.ok && !reconcileRes.skipped) {
        failedSteps.push('reconcile');
      }
    }

    // 5. Hydrate Contact Group memberships across both bulk & FTS5 (full budget by default).
    const shouldHydrateGroups = options?.hydrateGroupMemberships ?? budget === 'full';
    if (shouldHydrateGroups && !run.shouldStop()) {
      const apiClient = selectClient(deps, run.clientMode);
      for (const [bookId, groups] of Object.entries(groupsByBook)) {
        if (failedGroupBookIds.has(bookId)) {
          continue;
        }
        for (const group of groups) {
          if (run.shouldStop()) {
            return makeResult();
          }
          const groupFetchToken = deps.core.fences.captureFetchToken();
          if (group.member_count === 0) {
            const setRes = await setGroupMembersInStore(deps, group.id, [], {
              addressBookId: bookId,
              fetchToken: groupFetchToken,
              expectedGeneration: run.runGeneration,
              priority: 'background',
              signal: run.signal,
              diskFullGuard: run.diskFullGuard,
            });
            if (setRes.stoppedReason === 'disk_full' || run.diskFullGuard.isDiskFull()) {
              return makeResult('disk_full');
            }
            if (run.shouldStop()) {
              return makeResult();
            }
            continue;
          }

          try {
            const memberIds: string[] = [];
            let cursor: string | null = null;
            let groupComplete = false;
            for (let pageIdx = 0; pageIdx < maxPagesPerScope; pageIdx += 1) {
              if (run.shouldStop()) {
                break;
              }
              const res = await apiClient.GET('/api/v1/address-books/{id}/contacts', {
                signal: run.signal,
                params: {
                  path: { id: bookId },
                  query: {
                    limit: CONTACTS_PAGE_SIZE,
                    sort: 'first',
                    group_id: group.id,
                    ...(cursor ? { cursor } : {}),
                    direction: 'after',
                  },
                },
              });
              const data: components['schemas']['PageContactSummary'] = requireData(res);
              for (const item of data.items ?? []) {
                if (item.id.trim()) {
                  memberIds.push(item.id.trim());
                }
              }
              if (!data.has_more) {
                groupComplete = true;
                break;
              }
              if (!data.next_cursor || data.next_cursor === cursor) {
                break;
              }
              cursor = data.next_cursor;
            }
            if (groupComplete && !run.shouldStop()) {
              const setRes = await setGroupMembersInStore(deps, group.id, memberIds, {
                addressBookId: bookId,
                fetchToken: groupFetchToken,
                expectedGeneration: run.runGeneration,
                priority: 'background',
                signal: run.signal,
                diskFullGuard: run.diskFullGuard,
              });
              if (setRes.stoppedReason === 'disk_full' || run.diskFullGuard.isDiskFull()) {
                return makeResult('disk_full');
              }
              if (run.shouldStop()) {
                return makeResult();
              }
            }
          } catch (error) {
            const fatal = resultForFatal(run.classifyFatalError(error));
            if (fatal) {
              return fatal;
            }
            // Best-effort group membership hydration.
          }
        }
      }
    }

    // 6. Sign-in warm-up full detail hydration (`hydrateAllDetails: true`, bounded concurrency).
    const processedDetailIds = new Set<string>();
    if (options?.hydrateAllDetails && !run.shouldStop()) {
      const queue = [...summariesById.values()];
      if (queue.length > 0) {
        const workerCount = Math.max(1, Math.min(detailConcurrency, queue.length));
        let nextIdx = 0;
        let fatalStatus: ContactsBackgroundPrefetchStatus | null = null;

        await Promise.all(
          Array.from({ length: workerCount }, async () => {
            while (!run.shouldStop() && fatalStatus === null) {
              const currentIdx = nextIdx;
              nextIdx += 1;
              if (currentIdx >= queue.length) {
                return;
              }
              const summary = queue[currentIdx]!;
              const contactId = summary.id.trim();
              if (!contactId) {
                continue;
              }
              processedDetailIds.add(contactId);

              const expectedEtag = nullableText(summary.etag);
              if (expectedEtag !== null && options.isDetailFreshInMemory?.(contactId, expectedEtag)) {
                detailsSkippedFresh += 1;
                continue;
              }

              const cached = await readContactFromStore(deps, contactId);
              if (run.shouldStop() || fatalStatus !== null) {
                return;
              }
              const rowEtag = nullableText(cached?.etag);
              const detailEtag = nullableText(cached?.detail?.etag);
              if (
                cached?.detail &&
                expectedEtag !== null &&
                rowEtag === expectedEtag &&
                detailEtag === expectedEtag
              ) {
                detailsSkippedFresh += 1;
                continue;
              }

              try {
                const detailRes = await fetchContactDetailInStore(deps, {
                  contactId,
                  client: run.clientMode,
                  signal: run.signal,
                  diskFullGuard: run.diskFullGuard,
                  priority: 'background',
                  now: resolveNowIso(options?.now),
                });
                if (run.shouldDiscardPostCommitStep()) {
                  return;
                }
                if (detailRes.cacheCommitted) {
                  detailsHydrated += 1;
                  const emitted = await run.emitStep({
                    kind: 'detail',
                    contactId,
                    detail: detailRes.data,
                    latestSeq: detailRes.latestSeq,
                  });
                  if (!emitted || run.shouldStop()) {
                    return;
                  }
                }
              } catch (error) {
                const fatal = run.classifyFatalError(error);
                if (fatal) {
                  if (fatal !== 'stopped' && fatalStatus === null) {
                    fatalStatus = fatal;
                  }
                  return;
                }
                // Best-effort detail warm-up; single-contact failures never abort remaining items.
              }
            }
          }),
        );

        if (fatalStatus !== null) {
          return makeResult(fatalStatus);
        }
        if (run.shouldStop()) {
          return makeResult();
        }
      }
    }

    // 7. Quiet inactive-tab delta detail refresh (`targetContactIds`, capped at 10).
    const uniqueTargetContactIds = dedupeIds(options?.targetContactIds).slice(
      0,
      MAX_DELTA_CONTACT_DETAIL_FETCHES,
    );
    for (const contactId of uniqueTargetContactIds) {
      if (processedDetailIds.has(contactId)) {
        continue;
      }
      if (run.shouldStop()) {
        return makeResult();
      }
      const cached = await readContactFromStore(deps, contactId);
      if (run.shouldStop()) {
        return makeResult();
      }
      const rowEtag = nullableText(cached?.etag);
      const detailEtag = nullableText(cached?.detail?.etag);
      if (cached?.detail && rowEtag !== null && detailEtag === rowEtag) {
        detailsSkippedFresh += 1;
        continue;
      }
      try {
        const detailRes = await fetchContactDetailInStore(deps, {
          contactId,
          client: run.clientMode,
          signal: run.signal,
          diskFullGuard: run.diskFullGuard,
          priority: 'background',
          now: resolveNowIso(options?.now),
        });
        if (run.shouldDiscardPostCommitStep()) {
          return makeResult();
        }
        if (detailRes.cacheCommitted) {
          detailsHydrated += 1;
          if (
            !(await run.emitStep({
              kind: 'detail',
              contactId,
              detail: detailRes.data,
              latestSeq: detailRes.latestSeq,
            })) ||
            run.shouldStop()
          ) {
            return makeResult();
          }
        }
      } catch (error) {
        const fatal = resultForFatal(run.classifyFatalError(error));
        if (fatal) {
          return fatal;
        }
        // Best-effort delta detail refresh.
      }
    }

    return makeResult();
  } finally {
    run.cleanup();
  }
}
