import { parseLatestSeq, recordQuerySeqValue } from '@outpost/api-client';
import { hashKey, type InfiniteData, type QueryClient, type QueryKey } from '@tanstack/react-query';

import type { CapabilitySource } from '../auth/capabilities';
import type { AppTooOldDetails } from '../core/contracts';
import type { MobileAppStores } from '../core/runtime/app-stores';
import {
  DEFAULT_MOBILE_MAIL_LOCAL_COPY_WINDOW_DAYS,
  MAIL_PREFETCH_PAGE_SIZE,
  MAIL_QUERY_KEYS,
  MOBILE_MAIL_PREFETCH_MAX_DAYS,
  SHORT_BUDGET_NEWEST_CONVERSATION_LIMIT,
  SHORT_BUDGET_NEWEST_MESSAGE_LIMIT,
  resolveMobileMailPrefetchCutoffMs,
  resolveMobileMailPrefetchWindowDays,
  type MailListPageResult,
  type MailPrefetchBudget,
} from '../mail/domain';
import { isDiskFullError, type DiskFullGuard } from '../storage/disk-full';
import type {
  MailBackgroundPrefetchResult,
  MailBackgroundPrefetchStepEvent,
  MailPrefetchInboxTarget,
  MailPushWarmStatus,
  MailPushWarmStepEvent,
  WarmFollowUpPushResult,
  WarmNewMailPushResult,
} from '../stores';

const ME_PREFERENCES_QUERY_KEY = ['me', 'preferences'] as const;
const DEFAULT_INBOX_KEY = 'unified:all_inboxes';

export {
  DEFAULT_MOBILE_MAIL_LOCAL_COPY_WINDOW_DAYS,
  MAIL_PREFETCH_PAGE_SIZE,
  MOBILE_MAIL_PREFETCH_MAX_DAYS,
  SHORT_BUDGET_NEWEST_CONVERSATION_LIMIT,
  SHORT_BUDGET_NEWEST_MESSAGE_LIMIT,
  resolveMobileMailPrefetchCutoffMs,
  resolveMobileMailPrefetchWindowDays,
  type MailBackgroundPrefetchResult,
  type MailPrefetchBudget,
};

export type PushNewMailPrefetchStatus = MailPushWarmStatus;
export type PushNewMailPrefetchResult = WarmNewMailPushResult;
export type PushMailFollowUpPrefetchResult = WarmFollowUpPushResult;

function resolveGroupingHint(
  queryClient: QueryClient | undefined,
  explicit: boolean | undefined,
): boolean | undefined {
  if (explicit !== undefined) {
    return explicit;
  }
  const prefs = queryClient?.getQueryData<{ readonly mail_conversation_grouping?: boolean }>(
    ME_PREFERENCES_QUERY_KEY,
  );
  return typeof prefs?.mail_conversation_grouping === 'boolean'
    ? prefs.mail_conversation_grouping
    : undefined;
}

function resolveHiddenMailViewsHint(
  queryClient: QueryClient | undefined,
  explicit: readonly string[] | undefined,
): readonly string[] | undefined {
  if (explicit !== undefined) {
    return explicit;
  }
  const prefs = queryClient?.getQueryData<{ readonly mail_hidden_views?: readonly string[] }>(
    ME_PREFERENCES_QUERY_KEY,
  );
  if (!Array.isArray(prefs?.mail_hidden_views)) {
    return undefined;
  }
  return prefs.mail_hidden_views.filter((v): v is string => typeof v === 'string');
}

function collectActiveInboxTargets(
  queryClient: QueryClient | undefined,
): readonly MailPrefetchInboxTarget[] | undefined {
  if (!queryClient) {
    return undefined;
  }
  const targets: MailPrefetchInboxTarget[] = [];
  for (const query of queryClient.getQueryCache().findAll({
    predicate: (q) => {
      const [root, kind, sel] = q.queryKey as readonly unknown[];
      return root === 'mail' && kind === 'list' && sel === DEFAULT_INBOX_KEY;
    },
  })) {
    const [, , , modeRaw, sortRaw] = query.queryKey as readonly unknown[];
    if (
      (modeRaw !== 'grouped' && modeRaw !== 'flat') ||
      (sortRaw !== 'default' && sortRaw !== 'newest')
    ) {
      continue;
    }
    targets.push({
      grouping: modeRaw === 'grouped',
      sort: sortRaw,
    });
  }
  return targets.length > 0 ? targets : undefined;
}

function collectInitialMailListUpdatedAt(
  queryClient: QueryClient | undefined,
): ReadonlyMap<string, number> {
  const updatedAtByHash = new Map<string, number>();
  if (!queryClient) {
    return updatedAtByHash;
  }
  for (const query of queryClient.getQueryCache().findAll({
    predicate: (q) => {
      const [root, kind, sel] = q.queryKey as readonly unknown[];
      return (
        root === 'mail' &&
        kind === 'list' &&
        typeof sel === 'string' &&
        (sel === DEFAULT_INBOX_KEY || sel.startsWith('mail_view:'))
      );
    },
  })) {
    updatedAtByHash.set(query.queryHash, query.state.dataUpdatedAt);
  }
  return updatedAtByHash;
}

function tagQuerySeq(
  queryClient: QueryClient,
  queryKey: QueryKey,
  latestSeq: string | null,
  signal: AbortSignal | undefined,
): void {
  const parsed = parseLatestSeq(latestSeq);
  if (parsed !== undefined) {
    recordQuerySeqValue(queryClient, queryKey, parsed, { signal });
  }
}

/**
 * Bridges incremental `stores.mail.prefetchBackground` step completions into
 * `QueryClient`, records observed `latestSeq` values, and persists compact
 * launch snapshots immediately after each step so an OS background wake expiry
 * never loses partial progress.
 */
function createMailPrefetchStepBridge(
  queryClient: QueryClient | undefined,
  onPersistQueryKey: ((queryKey: QueryKey) => Promise<void>) | undefined,
  signal: AbortSignal | undefined,
  initialMailListUpdatedAt: ReadonlyMap<string, number>,
): ((step: MailBackgroundPrefetchStepEvent) => Promise<void>) | undefined {
  if (!queryClient) {
    return undefined;
  }

  const setTagAndPersist = async (
    queryKey: QueryKey,
    data: unknown,
    latestSeq: string | null,
  ): Promise<void> => {
    if (signal?.aborted) {
      return;
    }
    queryClient.setQueryData(queryKey, data);
    tagQuerySeq(queryClient, queryKey, latestSeq, signal);
    if (onPersistQueryKey && !signal?.aborted) {
      await onPersistQueryKey(queryKey);
    }
  };

  const updateIfLoaded = (queryKey: QueryKey, data: unknown, latestSeq: string | null): void => {
    if (signal?.aborted || queryClient.getQueryData(queryKey) === undefined) {
      return;
    }
    queryClient.setQueryData(queryKey, data);
    tagQuerySeq(queryClient, queryKey, latestSeq, signal);
  };

  return async (step) => {
    if (signal?.aborted) {
      return;
    }
    switch (step.kind) {
      case 'accounts':
        await setTagAndPersist(MAIL_QUERY_KEYS.accounts, [...step.items], step.latestSeq);
        return;

      case 'folders':
        await setTagAndPersist(MAIL_QUERY_KEYS.folders, [...step.items], step.latestSeq);
        return;

      case 'views':
        await setTagAndPersist(MAIL_QUERY_KEYS.views, [...step.items], step.latestSeq);
        return;

      case 'follow_up_counts':
        await setTagAndPersist(MAIL_QUERY_KEYS.followUpCounts, step.counts, step.latestSeq);
        return;

      case 'snooze_counts':
        await setTagAndPersist(MAIL_QUERY_KEYS.snoozeCounts, step.counts, step.latestSeq);
        return;

      case 'vips':
        await setTagAndPersist(MAIL_QUERY_KEYS.vips, step.vips, step.latestSeq);
        return;

      case 'follow_ups':
        updateIfLoaded(MAIL_QUERY_KEYS.followUps, step.followUps, step.latestSeq);
        return;

      case 'drafts_view':
        updateIfLoaded(MAIL_QUERY_KEYS.draftsView, step.page, step.latestSeq);
        return;

      case 'scheduled':
        updateIfLoaded(MAIL_QUERY_KEYS.scheduled, step.page, step.latestSeq);
        return;

      case 'outbox':
        updateIfLoaded(MAIL_QUERY_KEYS.outbox, [...step.items], step.latestSeq);
        return;

      case 'inbox_page': {
        const inboxKey = MAIL_QUERY_KEYS.list(DEFAULT_INBOX_KEY, step.grouping, step.sort);
        const existingInbox =
          queryClient.getQueryData<InfiniteData<MailListPageResult, string | undefined>>(inboxKey);
        if (existingInbox && Array.isArray(existingInbox.pages) && existingInbox.pages.length > 1) {
          // Never collapse a scrolled multi-page Inbox already loaded in memory;
          // intentionally skips `onPersistQueryKey` to preserve scrolled state in foreground.
          await queryClient.invalidateQueries({
            queryKey: inboxKey,
            exact: true,
            refetchType: 'none',
          });
          return;
        }
        const initialUpdatedAt = initialMailListUpdatedAt.get(hashKey(inboxKey));
        const currentUpdatedAt = queryClient.getQueryState(inboxKey)?.dataUpdatedAt ?? 0;
        if (
          (initialUpdatedAt !== undefined && currentUpdatedAt !== initialUpdatedAt) ||
          (initialUpdatedAt === undefined && existingInbox !== undefined && currentUpdatedAt > 0)
        ) {
          // A newer foreground fetch or mutation updated the Inbox mid-flight; do not clobber it.
          return;
        }
        const infiniteData: InfiniteData<MailListPageResult, string | undefined> = {
          pages: [step.page],
          pageParams: [undefined],
        };
        await setTagAndPersist(inboxKey, infiniteData, step.latestSeq);
        return;
      }

      case 'mail_view_page': {
        const viewKey = MAIL_QUERY_KEYS.list(`mail_view:${step.viewId}`, step.grouping, step.sort);
        const initialUpdatedAt = initialMailListUpdatedAt.get(hashKey(viewKey));
        if (initialUpdatedAt === undefined) {
          return;
        }
        const currentUpdatedAt = queryClient.getQueryState(viewKey)?.dataUpdatedAt ?? 0;
        const existingView =
          queryClient.getQueryData<InfiniteData<MailListPageResult, string | undefined>>(viewKey);
        if (
          existingView &&
          Array.isArray(existingView.pages) &&
          existingView.pages.length <= 1 &&
          currentUpdatedAt === initialUpdatedAt
        ) {
          queryClient.setQueryData<InfiniteData<MailListPageResult, string | undefined>>(viewKey, {
            pages: [step.page],
            pageParams: [undefined],
          });
          tagQuerySeq(queryClient, viewKey, step.latestSeq, signal);
        }
        return;
      }
    }
  };
}

/**
 * Bridges incremental `stores.mail.warmNewMailPush` and
 * `stores.mail.warmFollowUpPush` step completions into `QueryClient`, records
 * observed `latestSeq` values, preserves scrolled multi-page Inbox lists via
 * `refetchType: 'none'`, and persists compact launch snapshots immediately
 * after each step.
 */
function createMailPushWarmStepBridge(
  queryClient: QueryClient | undefined,
  onPersistQueryKey: ((queryKey: QueryKey) => Promise<void>) | undefined,
  signal: AbortSignal | undefined,
  isForeground: (() => boolean) | undefined,
  initialMailListUpdatedAt?: ReadonlyMap<string, number>,
): ((step: MailPushWarmStepEvent) => Promise<void>) | undefined {
  if (!queryClient) {
    return undefined;
  }

  const isStopped = (): boolean => Boolean(signal?.aborted) || Boolean(isForeground?.());

  const setTagAndPersist = async (
    queryKey: QueryKey,
    data: unknown,
    latestSeq: string | null,
    bestEffortPersist = false,
  ): Promise<void> => {
    if (isStopped()) {
      return;
    }
    queryClient.setQueryData(queryKey, data);
    tagQuerySeq(queryClient, queryKey, latestSeq, signal);
    if (onPersistQueryKey && !isStopped()) {
      if (bestEffortPersist) {
        try {
          await onPersistQueryKey(queryKey);
        } catch (error) {
          if (isDiskFullError(error)) {
            throw error;
          }
        }
      } else {
        await onPersistQueryKey(queryKey);
      }
    }
  };

  return async (step) => {
    if (isStopped()) {
      return;
    }
    switch (step.kind) {
      case 'folders':
        await setTagAndPersist(MAIL_QUERY_KEYS.folders, [...step.items], step.latestSeq, true);
        return;

      case 'inbox_page': {
        const inboxKey = MAIL_QUERY_KEYS.list(DEFAULT_INBOX_KEY, step.grouping, step.sort);
        const existingInbox =
          queryClient.getQueryData<InfiniteData<MailListPageResult, string | undefined>>(inboxKey);
        if (existingInbox && Array.isArray(existingInbox.pages) && existingInbox.pages.length > 1) {
          // User scrolled past page 1 before backgrounding: preserve loaded pages
          // in memory (marking stale for next focus) while page 1 is persisted in SQLite.
          await queryClient.invalidateQueries({
            queryKey: inboxKey,
            exact: true,
            refetchType: step.preserveScrolledPagesRefetchType,
          });
          return;
        }
        const initialUpdatedAt = initialMailListUpdatedAt?.get(hashKey(inboxKey));
        const currentUpdatedAt = queryClient.getQueryState(inboxKey)?.dataUpdatedAt ?? 0;
        if (
          (initialUpdatedAt !== undefined && currentUpdatedAt !== initialUpdatedAt) ||
          (initialUpdatedAt === undefined && existingInbox !== undefined && currentUpdatedAt > 0)
        ) {
          // A newer foreground fetch or mutation updated the Inbox mid-flight; do not clobber it.
          return;
        }
        const infiniteData: InfiniteData<MailListPageResult, string | undefined> = {
          pages: [step.page],
          pageParams: [undefined],
        };
        await setTagAndPersist(inboxKey, infiniteData, step.latestSeq);
        return;
      }

      case 'follow_ups':
        await setTagAndPersist(MAIL_QUERY_KEYS.followUps, step.followUps, step.latestSeq);
        return;

      case 'follow_up_counts':
        await setTagAndPersist(MAIL_QUERY_KEYS.followUpCounts, step.counts, step.latestSeq, true);
        return;

      case 'message_detail': {
        const msgKey = MAIL_QUERY_KEYS.message(step.messageId);
        queryClient.setQueryData(msgKey, step.message);
        tagQuerySeq(queryClient, msgKey, step.latestSeq, signal);
        if (step.message.id && step.message.id !== step.messageId) {
          const canonicalKey = MAIL_QUERY_KEYS.message(step.message.id);
          queryClient.setQueryData(canonicalKey, step.message);
          tagQuerySeq(queryClient, canonicalKey, step.latestSeq, signal);
        }
        return;
      }

      case 'safe_html': {
        const htmlKey = MAIL_QUERY_KEYS.messageHtml(step.messageId, false);
        queryClient.setQueryData(htmlKey, step.html);
        tagQuerySeq(queryClient, htmlKey, step.latestSeq, signal);
        return;
      }

      case 'conversation': {
        const convKey = MAIL_QUERY_KEYS.conversation(step.threadId);
        queryClient.setQueryData(convKey, step.conversation);
        tagQuerySeq(queryClient, convKey, step.latestSeq, signal);
        if (step.conversation.id && step.conversation.id !== step.threadId) {
          const canonicalKey = MAIL_QUERY_KEYS.conversation(step.conversation.id);
          queryClient.setQueryData(canonicalKey, step.conversation);
          tagQuerySeq(queryClient, canonicalKey, step.latestSeq, signal);
        }
        return;
      }
    }
  };
}

export interface RunMailBackgroundPrefetchOptions {
  readonly stores: Pick<MobileAppStores, 'mail'>;
  readonly queryClient?: QueryClient;
  readonly capabilities?: CapabilitySource;
  readonly budget?: MailPrefetchBudget;
  readonly signal?: AbortSignal;
  readonly now?: () => number;
  readonly diskFullGuard?: DiskFullGuard;
  readonly isGrouped?: boolean;
  readonly hiddenMailViews?: readonly string[];
  /** Optional targeted thread IDs to refresh immediately (e.g. from foreground delta catch-up). */
  readonly targetThreadIds?: readonly string[];
  /** Optional targeted message IDs to refresh immediately (e.g. from foreground delta catch-up). */
  readonly targetMessageIds?: readonly string[];
  /** Persists updated compact launch query keys (e.g. headless `query_snapshots`). */
  readonly onPersistQueryKey?: (queryKey: QueryKey) => Promise<void>;
}

/**
 * Thin snapshot-bridge adapter delegating all Mail background prefetch fetching,
 * caching, and retention pruning to `stores.mail.prefetchBackground`, and
 * bridging incremental `onStep` payloads into `QueryClient` + `onPersistQueryKey`.
 */
export function runMailBackgroundPrefetch(
  options: RunMailBackgroundPrefetchOptions,
): Promise<MailBackgroundPrefetchResult> {
  const initialMailListUpdatedAt = collectInitialMailListUpdatedAt(options.queryClient);
  return options.stores.mail.prefetchBackground({
    capabilities: options.capabilities,
    isGrouped: resolveGroupingHint(options.queryClient, options.isGrouped),
    hiddenMailViews: resolveHiddenMailViewsHint(options.queryClient, options.hiddenMailViews),
    inboxTargets: collectActiveInboxTargets(options.queryClient),
    budget: options.budget,
    signal: options.signal,
    now: options.now,
    diskFullGuard: options.diskFullGuard,
    targetThreadIds: options.targetThreadIds,
    targetMessageIds: options.targetMessageIds,
    onStep: createMailPrefetchStepBridge(
      options.queryClient,
      options.onPersistQueryKey,
      options.signal,
      initialMailListUpdatedAt,
    ),
  });
}

export interface RunPushNewMailPrefetchOptions {
  readonly stores: Pick<MobileAppStores, 'mail'>;
  readonly reference: string;
  readonly queryClient?: QueryClient;
  /** Optional server capabilities (used to detect `mail_view_summaries` and `mail_html_inline_cid`). */
  readonly capabilities?: CapabilitySource;
  readonly isGrouped?: boolean;
  readonly signal?: AbortSignal;
  readonly now?: () => number;
  readonly diskFullGuard?: DiskFullGuard;
  /** When `true`, the app is open in the foreground; stop cleanly and defer to foreground sync. */
  readonly isForeground?: () => boolean;
  /** Persists updated compact launch query keys (e.g. headless `query_snapshots`). */
  readonly onPersistQueryKey?: (queryKey: QueryKey) => Promise<void>;
  /** Invoked on HTTP 426 `app_too_old` (preserving local data untouched per ADR-0037). */
  readonly onAppTooOld?: (details: AppTooOldDetails) => void;
}

export interface RunPushMailFollowUpPrefetchOptions {
  readonly stores: Pick<MobileAppStores, 'mail'>;
  readonly reference: string;
  readonly queryClient?: QueryClient;
  /** Optional server capabilities (used to detect `mail_view_summaries` and `mail_html_inline_cid`). */
  readonly capabilities?: CapabilitySource;
  readonly signal?: AbortSignal;
  readonly now?: () => number;
  readonly diskFullGuard?: DiskFullGuard;
  /** When `true`, the app is open in the foreground; stop cleanly and defer to foreground sync. */
  readonly isForeground?: () => boolean;
  /** Persists updated compact launch query keys (e.g. headless `query_snapshots`). */
  readonly onPersistQueryKey?: (queryKey: QueryKey) => Promise<void>;
  /** Invoked on HTTP 426 `app_too_old` (preserving local data untouched per ADR-0037). */
  readonly onAppTooOld?: (details: AppTooOldDetails) => void;
}

/**
 * Thin snapshot-bridge adapter delegating new-mail (`mail`) visible-push
 * warming to `stores.mail.warmNewMailPush`, bridging incremental `onStep`
 * payloads into `QueryClient` (+ `latestSeq`) and persisting compact launch
 * snapshots via `onPersistQueryKey`.
 */
export function runPushNewMailPrefetch(
  options: RunPushNewMailPrefetchOptions,
): Promise<PushNewMailPrefetchResult> {
  const initialMailListUpdatedAt = collectInitialMailListUpdatedAt(options.queryClient);
  return options.stores.mail.warmNewMailPush({
    reference: options.reference,
    capabilities: options.capabilities,
    isGrouped: resolveGroupingHint(options.queryClient, options.isGrouped),
    inboxTargets: collectActiveInboxTargets(options.queryClient),
    signal: options.signal,
    now: options.now,
    diskFullGuard: options.diskFullGuard,
    isForeground: options.isForeground,
    onAppTooOld: options.onAppTooOld,
    onStep: createMailPushWarmStepBridge(
      options.queryClient,
      options.onPersistQueryKey,
      options.signal,
      options.isForeground,
      initialMailListUpdatedAt,
    ),
  });
}

/**
 * Thin snapshot-bridge adapter delegating Follow-up Reminder (`mail_followup`)
 * visible-push warming to `stores.mail.warmFollowUpPush`, bridging incremental
 * `onStep` payloads into `QueryClient` (+ `latestSeq`) and persisting compact
 * launch snapshots via `onPersistQueryKey`.
 */
export function runPushMailFollowUpPrefetch(
  options: RunPushMailFollowUpPrefetchOptions,
): Promise<PushMailFollowUpPrefetchResult> {
  return options.stores.mail.warmFollowUpPush({
    reference: options.reference,
    capabilities: options.capabilities,
    signal: options.signal,
    now: options.now,
    diskFullGuard: options.diskFullGuard,
    isForeground: options.isForeground,
    onAppTooOld: options.onAppTooOld,
    onStep: createMailPushWarmStepBridge(
      options.queryClient,
      options.onPersistQueryKey,
      options.signal,
      options.isForeground,
    ),
  });
}
