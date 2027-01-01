import type { InfiniteData, QueryClient, QueryKey } from '@tanstack/react-query';

import {
  contactsQueryKeys,
  type ContactDetailResult,
  type ContactPageResult,
  type GroupSummary,
} from '../contacts';
import type { AppTooOldDetails } from '../core/contracts';
import type { MobileAppStores } from '../core/runtime/app-stores';
import type { DiskFullGuard } from '../storage/disk-full';
import {
  CONTACTS_FULL_BUDGET_MAX_PAGES,
  CONTACTS_SHORT_BUDGET_MAX_PAGES,
  DEFAULT_CONTACT_DETAIL_CONCURRENCY,
  type ContactsBackgroundPrefetchResult,
  type ContactsBackgroundPrefetchStatus,
  type ContactsPrefetchBudget,
  type ContactsPrefetchStepEvent,
} from '../stores';

export {
  CONTACTS_FULL_BUDGET_MAX_PAGES,
  CONTACTS_SHORT_BUDGET_MAX_PAGES,
  DEFAULT_CONTACT_DETAIL_CONCURRENCY,
};
export type {
  ContactsBackgroundPrefetchResult,
  ContactsBackgroundPrefetchStatus,
  ContactsPrefetchBudget,
};

/**
 * Bridges incremental `stores.contacts.prefetchBackground` step completions into
 * `QueryClient` and persists compact launch snapshots immediately after each
 * step so an OS background wake expiry never loses partial progress.
 */
function createContactsPrefetchStepBridge(
  queryClient: QueryClient | undefined,
  onPersistQueryKey: ((queryKey: QueryKey) => Promise<void>) | undefined,
): ((step: ContactsPrefetchStepEvent) => Promise<void>) | undefined {
  if (!queryClient) {
    return undefined;
  }
  return async (step) => {
    switch (step.kind) {
      case 'address_books': {
        const key = contactsQueryKeys.addressBooks();
        queryClient.setQueryData(key, [...step.books]);
        await onPersistQueryKey?.(key);
        return;
      }
      case 'groups': {
        const key = contactsQueryKeys.groups(step.bookIdsKey);
        const groupsByBook: Record<string, GroupSummary[]> = {};
        for (const [bookId, groups] of Object.entries(step.groupsByBook)) {
          groupsByBook[bookId] = [...groups];
        }
        queryClient.setQueryData(key, groupsByBook);
        await onPersistQueryKey?.(key);
        return;
      }
      case 'index': {
        const key = contactsQueryKeys.index(step.scopeKey, step.sort, step.groupId);
        queryClient.setQueryData(key, step.index);
        await onPersistQueryKey?.(key);
        return;
      }
      case 'list': {
        const key = contactsQueryKeys.list(step.scopeKey, step.sort, step.groupId, null);
        queryClient.setQueryData<InfiniteData<ContactPageResult, string | null>>(key, {
          pages: [...step.pages],
          pageParams: [...step.pageParams],
        });
        await onPersistQueryKey?.(key);
        return;
      }
      case 'detail': {
        queryClient.setQueryData<ContactDetailResult>(
          contactsQueryKeys.detail(step.contactId),
          step.detail,
        );
        return;
      }
    }
  };
}

function createIsDetailFreshInMemory(
  queryClient: QueryClient | undefined,
): ((contactId: string, expectedEtag: string | null) => boolean) | undefined {
  if (!queryClient) {
    return undefined;
  }
  return (contactId, expectedEtag) => {
    const normalizedExpected = expectedEtag?.trim();
    if (!normalizedExpected) {
      return false;
    }
    const existing = queryClient.getQueryData<ContactDetailResult>(
      contactsQueryKeys.detail(contactId),
    );
    return Boolean(existing && existing.etag.trim() === normalizedExpected);
  };
}

export interface RunContactsBackgroundPrefetchOptions {
  readonly stores: Pick<MobileAppStores, 'contacts'>;
  readonly queryClient?: QueryClient;
  readonly hasUnifiedContacts?: boolean;
  readonly budget?: ContactsPrefetchBudget;
  readonly signal?: AbortSignal;
  readonly now?: () => number;
  readonly diskFullGuard?: DiskFullGuard;
  readonly onPersistQueryKey?: (queryKey: QueryKey) => Promise<void>;
  /** Optional changed contact IDs from quiet foreground delta catch-up. */
  readonly targetContactIds?: readonly string[];
  /** Optional override for max pages per scope (primarily for deterministic cap tests). */
  readonly maxPagesPerScope?: number;
  readonly onAppTooOld?: (details: AppTooOldDetails) => void;
}

export interface RunContactsWarmupPrefetchOptions {
  readonly stores: Pick<MobileAppStores, 'contacts'>;
  readonly queryClient?: QueryClient;
  readonly hasUnifiedContacts?: boolean;
  /** Bounded worker concurrency for full Contact detail hydration (defaults to `6`). */
  readonly detailConcurrency?: number;
  /** Optional override for max pages per scope (primarily for deterministic cap tests). */
  readonly maxPagesPerScope?: number;
  readonly signal?: AbortSignal;
  readonly now?: () => number;
  readonly diskFullGuard?: DiskFullGuard;
  readonly onPersistQueryKey?: (queryKey: QueryKey) => Promise<void>;
  readonly onAppTooOld?: (details: AppTooOldDetails) => void;
}

/**
 * Thin snapshot-bridge adapter delegating periodic and inactive-tab delta
 * Contacts background prefetch to `stores.contacts.prefetchBackground` and
 * persisting each completed step's snapshot incrementally into `QueryClient` +
 * `onPersistQueryKey`.
 */
export function runContactsBackgroundPrefetch(
  options: RunContactsBackgroundPrefetchOptions,
): Promise<ContactsBackgroundPrefetchResult> {
  return options.stores.contacts.prefetchBackground({
    budget: options.budget,
    maxPagesPerScope: options.maxPagesPerScope,
    hasUnifiedContacts: options.hasUnifiedContacts,
    targetContactIds: options.targetContactIds,
    diskFullGuard: options.diskFullGuard,
    signal: options.signal,
    now: options.now,
    onAppTooOld: options.onAppTooOld,
    onStep: createContactsPrefetchStepBridge(options.queryClient, options.onPersistQueryKey),
  });
}

/**
 * Thin snapshot-bridge adapter delegating fast foreground sign-in Contacts
 * warm-up to `stores.contacts.prefetchBackground` (full directory pagination +
 * bounded-concurrency detail hydration skipping fresh ETags in `QueryClient`
 * and SQLite, without unobserved sweeps or group-membership hydration).
 */
export function runContactsWarmupPrefetch(
  options: RunContactsWarmupPrefetchOptions,
): Promise<ContactsBackgroundPrefetchResult> {
  return options.stores.contacts.prefetchBackground({
    budget: 'full',
    maxPagesPerScope: options.maxPagesPerScope,
    hasUnifiedContacts: options.hasUnifiedContacts,
    sweepUnobserved: false,
    hydrateGroupMemberships: false,
    hydrateAllDetails: true,
    detailConcurrency: options.detailConcurrency ?? DEFAULT_CONTACT_DETAIL_CONCURRENCY,
    isDetailFreshInMemory: createIsDetailFreshInMemory(options.queryClient),
    diskFullGuard: options.diskFullGuard,
    signal: options.signal,
    now: options.now,
    onAppTooOld: options.onAppTooOld,
    onStep: createContactsPrefetchStepBridge(options.queryClient, options.onPersistQueryKey),
  });
}
