import { parseLatestSeq, recordQuerySeqValue, type OutpostApiClient } from '@outpost/api-client';
import type { InfiniteData, QueryClient, QueryKey } from '@tanstack/react-query';

import type { CapabilitySource } from '../auth/capabilities';
import type { MobileAppStores } from '../core/runtime/app-stores';
import type { MailListPageResult, MailListSort } from '../mail/domain';
import type { NotesSort } from '../notes';
import type { CacheStore } from '../storage/cache-db';

import {
  DEFAULT_INBOX_SELECTION_KEY,
  type BackgroundPrefetchFetcher,
  type PrefetchMailContext,
  type PrefetchPillarContext,
} from './background-prefetch';
import {
  runCalendarBackgroundPrefetch,
  type CalendarBackgroundPrefetchResult,
} from './calendar-background-prefetch';
import {
  runContactsBackgroundPrefetch,
  type ContactsBackgroundPrefetchResult,
} from './contacts-background-prefetch';
import {
  runDriveBackgroundPrefetch,
  type DriveBackgroundPrefetchResult,
} from './drive-background-prefetch';
import {
  runMailBackgroundPrefetch,
  type MailBackgroundPrefetchResult,
} from './mail-background-prefetch';
import {
  runNotesBackgroundPrefetch,
  type NotesBackgroundPrefetchResult,
} from './notes-background-prefetch';
import {
  runTasksBackgroundPrefetch,
  type TasksBackgroundPrefetchResult,
} from './tasks-background-prefetch';

/**
 * Fetch code for each background prefetch target, matched by query key, calling
 * the same fetch functions the screens use so the data lands in the shape they
 * read. Kept apart from `background-prefetch.ts` so the runner stays free of
 * screen imports.
 */
export interface BackgroundPrefetchFetcherDeps {
  readonly apiClient?: OutpostApiClient;
  readonly cacheStore?: CacheStore | null;
  readonly stores?: Pick<
    MobileAppStores,
    'mail' | 'tasks' | 'calendar' | 'contacts' | 'drive'
  > | null;
  readonly queryClient?: QueryClient;
  readonly capabilities?: CapabilitySource;
}

const MAIL_SORTS: ReadonlySet<string> = new Set<MailListSort>(['default', 'newest']);
const TASK_VIEWS: ReadonlySet<string> = new Set(['all', 'today', 'upcoming']);

export function createBackgroundPrefetchFetchers(
  deps: BackgroundPrefetchFetcherDeps,
): (queryKey: QueryKey) => BackgroundPrefetchFetcher | null {
  const { stores, queryClient, capabilities } = deps;
  return (queryKey) => {
    const [root, kind, a, b, c, ...rest] = queryKey as readonly unknown[];

    if (root === 'mail' && kind === 'list' && a === DEFAULT_INBOX_SELECTION_KEY) {
      if (
        !stores ||
        (b !== 'grouped' && b !== 'flat') ||
        typeof c !== 'string' ||
        !MAIL_SORTS.has(c)
      ) {
        return null;
      }
      const grouping = b === 'grouped';
      const sort = c as MailListSort;
      return async (signal) => {
        const res = await stores.mail.fetchListPage({
          selection: { kind: 'unified', id: 'all_inboxes' },
          grouping,
          sort,
          signal,
          capabilities,
          client: 'background',
        });
        if (queryClient && !res.fromCache && res.latestSeq !== null) {
          const parsedSeq = parseLatestSeq(res.latestSeq);
          if (parsedSeq !== undefined) {
            recordQuerySeqValue(queryClient, queryKey, parsedSeq, { signal });
          }
        }
        const data: InfiniteData<MailListPageResult, string | undefined> = {
          pages: [res.page],
          pageParams: [undefined],
        };
        return data;
      };
    }

    if (root === 'calendar' && kind === 'occurrences') {
      if (!stores || typeof a !== 'string' || typeof b !== 'string' || typeof c !== 'string') {
        return null;
      }
      return async (signal) => {
        const res = await stores.calendar.fetchOccurrencesRange({
          start: a,
          end: b,
          timezone: c,
          signal,
          capabilities,
          client: 'background',
        });
        return res.data;
      };
    }

    if (root === 'tasks' && kind === 'list') {
      if (!stores || typeof a !== 'string' || !TASK_VIEWS.has(a) || typeof b !== 'string') {
        return null;
      }
      const tags = [c, ...rest].filter((tag): tag is string => typeof tag === 'string');
      const view = a as 'all' | 'today' | 'upcoming';
      return async (signal) => {
        const res = await stores.tasks.fetchView({
          view,
          timezone: b,
          tags,
          signal,
          client: 'background',
        });
        return res.data;
      };
    }

    return null;
  };
}

export interface CreateCalendarBackgroundPrefetchRunnerDeps {
  readonly stores: Pick<MobileAppStores, 'calendar'>;
  readonly queryClient?: QueryClient;
  readonly capabilities?: CapabilitySource;
  readonly timezone?: string | null;
  readonly onPersistQueryKey?: (queryKey: QueryKey) => Promise<void>;
}

/**
 * Builds the `prefetchCalendar` runner passed to `runBackgroundReadPrefetch`,
 * delegating directly to `stores.calendar.prefetchBackground` through the thin
 * snapshot-bridge adapter.
 */
export function createCalendarBackgroundPrefetchRunner(
  deps: CreateCalendarBackgroundPrefetchRunnerDeps,
): (ctx: PrefetchPillarContext) => Promise<CalendarBackgroundPrefetchResult> {
  return (ctx) =>
    runCalendarBackgroundPrefetch({
      stores: deps.stores,
      queryClient: deps.queryClient,
      capabilities: deps.capabilities,
      timezone: deps.timezone,
      budget: ctx.budget,
      signal: ctx.signal,
      now: () => ctx.nowMs,
      diskFullGuard: ctx.diskFullGuard,
      onPersistQueryKey: deps.onPersistQueryKey,
    });
}

export interface CreateContactsBackgroundPrefetchRunnerDeps {
  readonly stores: Pick<MobileAppStores, 'contacts'>;
  readonly queryClient?: QueryClient;
  readonly hasUnifiedContacts?: boolean;
  readonly onPersistQueryKey?: (queryKey: QueryKey) => Promise<void>;
}

/**
 * Builds the `prefetchContacts` runner passed to `runBackgroundReadPrefetch`,
 * delegating directly to `stores.contacts.prefetchBackground` through the thin
 * snapshot-bridge adapter.
 */
export function createContactsBackgroundPrefetchRunner(
  deps: CreateContactsBackgroundPrefetchRunnerDeps,
): (ctx: PrefetchPillarContext) => Promise<ContactsBackgroundPrefetchResult> {
  return async (ctx) => {
    const res = await runContactsBackgroundPrefetch({
      stores: deps.stores,
      queryClient: deps.queryClient,
      hasUnifiedContacts: deps.hasUnifiedContacts,
      budget: ctx.budget,
      signal: ctx.signal,
      now: () => ctx.nowMs,
      diskFullGuard: ctx.diskFullGuard,
      onPersistQueryKey: deps.onPersistQueryKey,
    });
    if (
      res.failedSteps.length === 0 &&
      (res.status === 'unauthorized' ||
        res.status === 'app_too_old' ||
        res.status === 'stale_generation')
    ) {
      return {
        ...res,
        failedSteps: [`contacts:${res.status}`],
      };
    }
    return res;
  };
}

export interface CreateTasksBackgroundPrefetchRunnerDeps {
  readonly stores: Pick<MobileAppStores, 'tasks'>;
  readonly queryClient?: QueryClient;
  readonly timezone?: string | null;
  readonly onPersistQueryKey?: (queryKey: QueryKey) => Promise<void>;
}

/**
 * Builds the `prefetchTasks` runner passed to `runBackgroundReadPrefetch`,
 * delegating directly to `stores.tasks.prefetchBackground` through the thin
 * snapshot-bridge adapter.
 */
export function createTasksBackgroundPrefetchRunner(
  deps: CreateTasksBackgroundPrefetchRunnerDeps,
): (ctx: PrefetchPillarContext) => Promise<TasksBackgroundPrefetchResult> {
  return async (ctx) => {
    const res = await runTasksBackgroundPrefetch({
      stores: deps.stores,
      queryClient: deps.queryClient,
      timezone: deps.timezone,
      budget: ctx.budget,
      signal: ctx.signal,
      now: () => ctx.nowMs,
      diskFullGuard: ctx.diskFullGuard,
      onPersistQueryKey: deps.onPersistQueryKey,
    });
    if (
      res.failedSteps.length === 0 &&
      (res.status === 'unauthorized' ||
        res.status === 'app_too_old' ||
        res.status === 'stale_generation')
    ) {
      return {
        ...res,
        failedSteps: [`tasks:${res.status}`],
      };
    }
    return res;
  };
}

export interface CreateDriveBackgroundPrefetchRunnerDeps {
  readonly stores: Pick<MobileAppStores, 'drive'>;
  readonly queryClient?: QueryClient;
  readonly capabilities?: CapabilitySource;
  readonly showHidden?: boolean;
  readonly onPersistQueryKey?: (queryKey: QueryKey) => Promise<void>;
}

/**
 * Builds the `prefetchDrive` runner passed to `runBackgroundReadPrefetch`,
 * delegating directly to `stores.drive.prefetchBackground` through the thin
 * snapshot-bridge adapter.
 */
export function createDriveBackgroundPrefetchRunner(
  deps: CreateDriveBackgroundPrefetchRunnerDeps,
): (ctx: PrefetchPillarContext) => Promise<DriveBackgroundPrefetchResult> {
  return async (ctx) => {
    const res = await runDriveBackgroundPrefetch({
      stores: deps.stores,
      queryClient: deps.queryClient,
      capabilities: deps.capabilities,
      showHidden: deps.showHidden,
      budget: ctx.budget,
      signal: ctx.signal,
      now: () => ctx.nowMs,
      diskFullGuard: ctx.diskFullGuard,
      onPersistQueryKey: deps.onPersistQueryKey,
    });
    if (res.failedSteps.length === 0 && res.staleGeneration) {
      return {
        ...res,
        failedSteps: ['drive:stale_generation'],
      };
    }
    return res;
  };
}

export interface CreateNotesBackgroundPrefetchRunnerDeps {
  readonly stores: Pick<MobileAppStores, 'notes'>;
  readonly queryClient?: QueryClient;
  readonly capabilities?: CapabilitySource;
  readonly sort?: NotesSort;
  readonly onPersistQueryKey?: (queryKey: QueryKey) => Promise<void>;
  readonly refreshScratchpad?: (signal: AbortSignal | undefined) => Promise<void>;
}

/**
 * Builds the `prefetchNotes` runner passed to `runBackgroundReadPrefetch`,
 * delegating directly to `stores.notes.prefetchBackground` through the thin
 * snapshot-bridge adapter.
 */
export function createNotesBackgroundPrefetchRunner(
  deps: CreateNotesBackgroundPrefetchRunnerDeps,
): (ctx: PrefetchPillarContext) => Promise<NotesBackgroundPrefetchResult> {
  return async (ctx) => {
    const res = await runNotesBackgroundPrefetch({
      stores: deps.stores,
      queryClient: deps.queryClient,
      capabilities: deps.capabilities,
      sort: deps.sort,
      budget: ctx.budget,
      signal: ctx.signal,
      now: () => ctx.nowMs,
      diskFullGuard: ctx.diskFullGuard,
      onPersistQueryKey: deps.onPersistQueryKey,
      refreshScratchpad: deps.refreshScratchpad,
    });
    if (res.failedSteps.length === 0 && res.staleGeneration) {
      return {
        ...res,
        failedSteps: ['notes:stale_generation'],
      };
    }
    return res;
  };
}

export interface CreateMailBackgroundPrefetchRunnerDeps {
  readonly stores: Pick<MobileAppStores, 'mail'>;
  readonly queryClient?: QueryClient;
  readonly capabilities?: CapabilitySource;
  readonly onPersistQueryKey?: (queryKey: QueryKey) => Promise<void>;
}

/**
 * Builds the `prefetchMail` runner passed to `runBackgroundReadPrefetch`,
 * delegating directly to `stores.mail.prefetchBackground` through the thin
 * snapshot-bridge adapter.
 */
export function createMailBackgroundPrefetchRunner(
  deps: CreateMailBackgroundPrefetchRunnerDeps,
): (ctx: PrefetchMailContext) => Promise<MailBackgroundPrefetchResult> {
  return async (ctx) => {
    const res = await runMailBackgroundPrefetch({
      stores: deps.stores,
      queryClient: deps.queryClient,
      capabilities: deps.capabilities,
      budget: ctx.budget,
      signal: ctx.signal,
      now: () => ctx.nowMs,
      diskFullGuard: ctx.diskFullGuard,
      onPersistQueryKey: deps.onPersistQueryKey,
    });
    if (res.failedSteps.length === 0 && res.staleGeneration) {
      return {
        ...res,
        failedSteps: ['mail:stale_generation'],
      };
    }
    return res;
  };
}
