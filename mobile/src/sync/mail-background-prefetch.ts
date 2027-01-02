import {
  parseLatestSeq,
  recordQuerySeq,
  recordQuerySeqValue,
  type OutpostApiClient,
} from '@outpost/api-client';
import { hashKey, type InfiniteData, type QueryClient, type QueryKey } from '@tanstack/react-query';

import { MOBILE_CAPABILITIES, hasCapability, type CapabilitySource } from '../auth/capabilities';
import type { AppTooOldDetails } from '../core/contracts';
import { parseAppTooOldResponse } from '../core/http';
import type { MobileAppStores } from '../core/runtime/app-stores';
import {
  DEFAULT_MOBILE_MAIL_LOCAL_COPY_WINDOW_DAYS,
  MAIL_PREFETCH_PAGE_SIZE,
  MAIL_QUERY_KEYS,
  MOBILE_MAIL_PREFETCH_MAX_DAYS,
  SHORT_BUDGET_NEWEST_CONVERSATION_LIMIT,
  SHORT_BUDGET_NEWEST_MESSAGE_LIMIT,
  containsRemoteImageProxyUrl,
  isSafeBlockedMailHtmlDocument,
  parseMailTimestampMs,
  resolveMobileMailPrefetchCutoffMs,
  resolveMobileMailPrefetchWindowDays,
  type CachedSafeMailHtmlDocument,
  type MailConversation,
  type MailListPageResult,
  type MailListSort,
  type MailMessageDetail,
  type MailPrefetchBudget,
} from '../mail/domain';
import {
  fetchAndPrepareMailHtml,
  prepareMailHtmlDocument,
  type MailMessageHtmlResource,
  type PreparedMailHtml,
} from '../mail/html-pipeline';
import { resolvePushTargetFields } from '../navigation/link-router';
// TEMPORARY (#1789, removed in #1790): retained solely for `runPushNewMailPrefetch`
// and `runPushMailFollowUpPrefetch` until visible-push Mail warming migrates to `stores.mail`.
import {
  fetchMailListPage,
  writeCachedMailFollowUpCounts,
  writeCachedMailFollowUps,
} from '../screens/email/mail-queries';
import {
  deleteCachedMailConversations,
  deleteCachedMailMessages,
  deleteCachedMailMessagesByThread,
  saveCachedMailSafeHtml,
  upsertCachedMailConversations,
  upsertCachedMailMessages,
} from '../storage/bulk-cache';
import type { CacheStore } from '../storage/cache-db';
import { createDiskFullGuard, type DiskFullGuard } from '../storage/disk-full';
import type {
  MailBackgroundPrefetchResult,
  MailBackgroundPrefetchStepEvent,
  MailPrefetchInboxTarget,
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

const parseTimestampMs = parseMailTimestampMs;

function resolveGroupingPreference(
  queryClient: QueryClient | undefined,
  explicit: boolean | undefined,
): boolean {
  if (explicit !== undefined) {
    return explicit;
  }
  const prefs = queryClient?.getQueryData<{ readonly mail_conversation_grouping?: boolean }>(
    ME_PREFERENCES_QUERY_KEY,
  );
  if (prefs && typeof prefs.mail_conversation_grouping === 'boolean') {
    return prefs.mail_conversation_grouping;
  }
  return true;
}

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
          void queryClient.invalidateQueries({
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
  readonly reference: string;
  readonly apiClient: OutpostApiClient;
  readonly cacheStore: CacheStore;
  readonly queryClient?: QueryClient;
  readonly instanceUrl?: string | null;
  readonly getAccessToken?: () => Promise<string | null | undefined> | string | null | undefined;
  readonly fetchImpl?: typeof fetch;
  readonly protocolRevision?: number;
  readonly signal?: AbortSignal;
  readonly now?: () => number;
  readonly diskFullGuard?: DiskFullGuard;
  readonly isGrouped?: boolean;
  /** Optional server capabilities (used to detect `mail_view_summaries`). */
  readonly capabilities?: CapabilitySource;
  /** When `true`, the app is open in the foreground; stop cleanly and defer to foreground sync. */
  readonly isForeground?: () => boolean;
  /** Persists updated compact launch query keys (e.g. headless `query_snapshots`). */
  readonly onPersistQueryKey?: (queryKey: QueryKey) => Promise<void>;
  /** Invoked on HTTP 426 `app_too_old` (preserving local data untouched per ADR-0037). */
  readonly onAppTooOld?: (details: AppTooOldDetails) => void;
}

export type PushNewMailPrefetchStatus =
  | 'completed'
  | 'deferred_foreground'
  | 'not_found'
  | 'unauthorized'
  | 'app_too_old'
  | 'disk_full'
  | 'aborted'
  | 'failed';

export interface PushNewMailPrefetchResult {
  readonly status: PushNewMailPrefetchStatus;
  readonly reference: string;
  readonly resolvedMessageId: string | null;
  readonly resolvedThreadId: string | null;
  readonly notificationResolved: boolean;
  readonly inboxSynced: boolean;
  readonly conversationsCached: number;
  readonly messagesCached: number;
  readonly safeHtmlCached: number;
  readonly skippedUnsafeHtmlCount: number;
  readonly stoppedOnDiskFull: boolean;
  readonly aborted: boolean;
  readonly failedSteps: readonly string[];
}

interface PushMailTargetWarmResult {
  readonly resolvedMessageId: string | null;
  readonly resolvedThreadId: string | null;
  readonly conversationsCached: number;
  readonly messagesCached: number;
  readonly safeHtmlCached: number;
  readonly skippedUnsafeHtmlCount: number;
}

async function warmPushMailTarget(options: {
  readonly apiClient: OutpostApiClient;
  readonly cacheStore: CacheStore;
  readonly queryClient?: QueryClient;
  readonly instanceUrl?: string | null;
  readonly getAccessToken?: RunPushNewMailPrefetchOptions['getAccessToken'];
  readonly fetchImpl?: typeof fetch;
  readonly protocolRevision?: number;
  readonly signal?: AbortSignal;
  readonly hasMailViewSummaries: boolean;
  readonly supportsInlineCid: boolean;
  readonly nowIso: string;
  readonly diskFullGuard: DiskFullGuard;
  readonly shouldStop: () => boolean;
  readonly failedSteps: string[];
  readonly initialMessageId: string | null;
  readonly initialThreadId: string | null;
}): Promise<PushMailTargetWarmResult> {
  const {
    apiClient,
    cacheStore,
    queryClient,
    instanceUrl,
    getAccessToken,
    fetchImpl,
    protocolRevision,
    signal,
    hasMailViewSummaries,
    supportsInlineCid,
    nowIso,
    diskFullGuard,
    shouldStop,
    failedSteps,
  } = options;

  let resolvedMessageId = options.initialMessageId;
  let resolvedThreadId = options.initialThreadId;
  let conversationsCached = 0;
  let messagesCached = 0;
  let safeHtmlCached = 0;
  let skippedUnsafeHtmlCount = 0;

  const fetchSafeBlockedHtml = async (
    messageId: string,
  ): Promise<{ readonly doc: PreparedMailHtml | null; readonly transientError: boolean }> => {
    if (shouldStop()) {
      return { doc: null, transientError: false };
    }
    const resolvedInstanceUrl = instanceUrl?.trim() || 'https://outpost.local';
    let prepared: PreparedMailHtml | null = null;

    if (instanceUrl && getAccessToken) {
      const token = await Promise.resolve(getAccessToken()).catch(() => null);
      if (token && !shouldStop()) {
        try {
          prepared = await fetchAndPrepareMailHtml({
            instanceUrl,
            messageId,
            accessToken: token,
            loadRemote: false,
            inlineCid: supportsInlineCid,
            protocolRevision,
            signal,
            fetchImpl,
          });
        } catch {
          if (shouldStop()) {
            return { doc: null, transientError: false };
          }
          prepared = null;
        }
      }
    }

    if (!prepared && !shouldStop()) {
      const res = await apiClient.GET('/api/v1/mail/messages/{id}/html', {
        params: {
          path: { id: messageId },
          query: supportsInlineCid
            ? { load_remote: false, inline_cid: true }
            : { load_remote: false },
        },
        signal,
      });
      if (shouldStop()) {
        return { doc: null, transientError: false };
      }
      if (!res.response.ok || !res.data) {
        return { doc: null, transientError: res.response.status !== 404 };
      }
      const rawDoc = res.data as unknown as MailMessageHtmlResource;
      prepared = prepareMailHtmlDocument(
        {
          ...rawDoc,
          inline_images: rawDoc.inline_images ?? [],
        },
        { instanceUrl: resolvedInstanceUrl },
      );
    }

    if (!prepared) {
      return { doc: null, transientError: false };
    }

    // ADR-0034 hard invariant: NEVER persist remote-loaded HTML or signed remote-image proxy URLs.
    if (
      prepared.remoteImagesLoaded !== false ||
      prepared.securityPolicy.mode !== 'blocked' ||
      containsRemoteImageProxyUrl(prepared.html) ||
      !isSafeBlockedMailHtmlDocument(prepared)
    ) {
      skippedUnsafeHtmlCount += 1;
      return { doc: null, transientError: false };
    }

    return { doc: prepared, transientError: false };
  };

  const prefetchMessageAndSafeHtml = async (messageId: string): Promise<string | null> => {
    if (shouldStop()) {
      return null;
    }
    let detail: MailMessageDetail | null = null;
    try {
      const msgRes = await apiClient.GET('/api/v1/mail/messages/{id}', {
        params: { path: { id: messageId } },
        signal,
      });
      if (shouldStop()) {
        return null;
      }
      if (msgRes.response.status === 404) {
        await diskFullGuard.run(() => deleteCachedMailMessages(cacheStore, [messageId]));
        return null;
      }
      if (msgRes.response.ok && msgRes.data) {
        detail = msgRes.data;
        const detailViewIds = Array.isArray(detail.views)
          ? detail.views
          : hasMailViewSummaries
            ? []
            : undefined;
        const msgWrite = await upsertCachedMailMessages(
          cacheStore,
          [
            {
              messageId: detail.id,
              threadId: detail.thread_id || resolvedThreadId || '',
              accountId: detail.account_id || '',
              folderId: detail.folder_id || '',
              dateIso: detail.received_at,
              dateMs: parseTimestampMs(detail.received_at),
              isRead: detail.is_read,
              isFlagged: detail.is_flagged,
              ...(detailViewIds !== undefined
                ? { viewIds: detailViewIds, mergeViewIds: false }
                : {}),
              detail,
            },
          ],
          { priority: 'background', diskFullGuard, now: nowIso },
        );
        if (msgWrite.stoppedOnDiskFull) {
          return detail.thread_id || null;
        }
        messagesCached += msgWrite.writtenCount;
        if (queryClient && !shouldStop()) {
          const msgKey = MAIL_QUERY_KEYS.message(detail.id);
          queryClient.setQueryData(msgKey, detail);
          if (typeof msgRes.response?.headers?.get === 'function') {
            recordQuerySeq(msgRes.response, { client: queryClient, queryKey: msgKey });
          }
        }
      } else {
        failedSteps.push(`mail:message:${messageId}`);
      }
    } catch {
      if (shouldStop()) {
        return null;
      }
      failedSteps.push(`mail:message:${messageId}`);
    }

    if (shouldStop()) {
      return detail?.thread_id || null;
    }

    const shouldFetchHtml = detail ? Boolean(detail.has_html) : true;
    if (shouldFetchHtml) {
      try {
        const htmlRes = await fetchSafeBlockedHtml(messageId);
        if (htmlRes.transientError) {
          failedSteps.push(`mail:html:${messageId}`);
        } else if (htmlRes.doc && !shouldStop()) {
          const saved = await saveCachedMailSafeHtml(
            cacheStore,
            messageId,
            htmlRes.doc as unknown as CachedSafeMailHtmlDocument,
            { priority: 'background', diskFullGuard, now: nowIso },
          );
          if (saved) {
            safeHtmlCached += 1;
            if (queryClient && !shouldStop()) {
              queryClient.setQueryData(MAIL_QUERY_KEYS.messageHtml(messageId, false), htmlRes.doc);
            }
          }
        }
      } catch {
        if (shouldStop()) {
          return detail?.thread_id || null;
        }
        failedSteps.push(`mail:html:${messageId}`);
      }
    }

    return detail?.thread_id || null;
  };

  const prefetchConversation = async (threadId: string): Promise<MailConversation | null> => {
    if (shouldStop()) {
      return null;
    }
    try {
      const convRes = await apiClient.GET('/api/v1/mail/conversations/{id}', {
        params: { path: { id: threadId } },
        signal,
      });
      if (shouldStop()) {
        return null;
      }
      if (convRes.response.status === 404) {
        await diskFullGuard.run(() => deleteCachedMailConversations(cacheStore, [threadId]));
        await diskFullGuard.run(() => deleteCachedMailMessagesByThread(cacheStore, threadId));
        return null;
      }
      if (!convRes.response.ok || !convRes.data) {
        failedSteps.push(`mail:conversation:${threadId}`);
        return null;
      }
      const conv = convRes.data;
      const convMessages = conv.messages ?? [];
      const convFolderIds = Array.from(
        new Set(
          convMessages
            .map((m) => m.folder_id)
            .filter((fid): fid is string => Boolean(fid && fid.trim())),
        ),
      );
      const newestMsg = convMessages.reduce<
        NonNullable<MailConversation['messages']>[number] | null
      >((best, cur) => {
        if (!best) return cur;
        return parseTimestampMs(cur.received_at) >= parseTimestampMs(best.received_at) ? cur : best;
      }, null);
      const convViewIds = Array.isArray(conv.views)
        ? conv.views
        : hasMailViewSummaries
          ? []
          : undefined;
      const convWrite = await upsertCachedMailConversations(
        cacheStore,
        [
          {
            threadId: conv.id,
            accountId: conv.account_id,
            primaryFolderId: convFolderIds[0] ?? '',
            folderIds: convFolderIds,
            mergeFolderIds: false,
            ...(convViewIds !== undefined ? { viewIds: convViewIds, mergeViewIds: false } : {}),
            subject: conv.subject || '',
            latestAt: newestMsg?.received_at || undefined,
            isRead: convMessages.length > 0 ? convMessages.every((m) => m.is_read) : undefined,
            isFlagged: convMessages.length > 0 ? convMessages.some((m) => m.is_flagged) : undefined,
            detail: conv,
          },
        ],
        { priority: 'background', diskFullGuard, now: nowIso },
      );
      if (convWrite.stoppedOnDiskFull) {
        return conv;
      }
      conversationsCached += convWrite.writtenCount;
      if (queryClient && !shouldStop()) {
        const convKey = MAIL_QUERY_KEYS.conversation(conv.id);
        queryClient.setQueryData(convKey, conv);
        if (typeof convRes.response?.headers?.get === 'function') {
          recordQuerySeq(convRes.response, { client: queryClient, queryKey: convKey });
        }
      }
      return conv;
    } catch {
      if (shouldStop()) {
        return null;
      }
      failedSteps.push(`mail:conversation:${threadId}`);
      return null;
    }
  };

  if (resolvedMessageId) {
    const discoveredThreadId = await prefetchMessageAndSafeHtml(resolvedMessageId);
    const threadToPrefetch = discoveredThreadId || resolvedThreadId;
    if (threadToPrefetch) {
      resolvedThreadId = threadToPrefetch;
      if (!shouldStop()) {
        await prefetchConversation(threadToPrefetch);
      }
    }
  } else if (resolvedThreadId) {
    const conv = await prefetchConversation(resolvedThreadId);
    const convMessages = conv?.messages ?? [];
    const newestMsg = convMessages.reduce<NonNullable<MailConversation['messages']>[number] | null>(
      (best, cur) => {
        if (!best) return cur;
        return parseTimestampMs(cur.received_at) >= parseTimestampMs(best.received_at) ? cur : best;
      },
      null,
    );
    if (newestMsg?.id && !shouldStop()) {
      resolvedMessageId = newestMsg.id;
      await prefetchMessageAndSafeHtml(newestMsg.id);
    }
  }

  return {
    resolvedMessageId,
    resolvedThreadId,
    conversationsCached,
    messagesCached,
    safeHtmlCached,
    skippedUnsafeHtmlCount,
  };
}

/**
 * Lightweight background new-mail push wake prefetch (Spec #1276, #1333, ADR-0026, ADR-0034, ADR-0036):
 * 1. Resolves the opaque push `reference` via `GET /api/v1/push/notifications/{reference}`
 *    to identify the notified message/thread.
 * 2. Syncs the Inbox list (`unified:all_inboxes` + folder metadata) into `cache.db` (and `QueryClient` if provided).
 * 3. Prefetches the notified message's JSON, parent conversation JSON, and strictly blocked
 *    safe `load_remote=false` HTML into `cache.db` (never persisting signed remote-image proxy URLs
 *    and never downloading attachments).
 * 4. Defers immediately to foreground sync if the app is open or returns to the foreground mid-wake.
 */
export async function runPushNewMailPrefetch(
  options: RunPushNewMailPrefetchOptions,
): Promise<PushNewMailPrefetchResult> {
  const {
    apiClient,
    cacheStore,
    queryClient,
    instanceUrl,
    getAccessToken,
    fetchImpl,
    protocolRevision,
    signal,
    isForeground,
    onPersistQueryKey,
    onAppTooOld,
  } = options;
  const reference = options.reference.trim();
  const hasMailViewSummaries = hasCapability(
    options.capabilities,
    MOBILE_CAPABILITIES.MAIL_VIEW_SUMMARIES,
  );
  const supportsInlineCid = hasCapability(
    options.capabilities,
    MOBILE_CAPABILITIES.MAIL_HTML_INLINE_CID,
  );
  const nowMs = (options.now ?? Date.now)();
  const nowIso = new Date(nowMs).toISOString();
  const diskFullGuard: DiskFullGuard = options.diskFullGuard ?? createDiskFullGuard();
  const failedSteps: string[] = [];

  let resolvedMessageId: string | null = null;
  let resolvedThreadId: string | null = null;
  let notificationResolved = false;
  let referenceNotFound = false;
  let inboxSynced = false;
  let conversationsCached = 0;
  let messagesCached = 0;
  let safeHtmlCached = 0;
  let skippedUnsafeHtmlCount = 0;

  const isForegroundActive = (): boolean => Boolean(isForeground?.());
  const shouldStop = (): boolean =>
    Boolean(signal?.aborted) || diskFullGuard.isDiskFull() || isForegroundActive();

  const makeResult = (overrideStatus?: PushNewMailPrefetchStatus): PushNewMailPrefetchResult => {
    const status: PushNewMailPrefetchStatus =
      overrideStatus ??
      (isForegroundActive()
        ? 'deferred_foreground'
        : signal?.aborted
          ? 'aborted'
          : diskFullGuard.isDiskFull()
            ? 'disk_full'
            : failedSteps.length > 0
              ? 'failed'
              : 'completed');
    return {
      status,
      reference,
      resolvedMessageId,
      resolvedThreadId,
      notificationResolved,
      inboxSynced,
      conversationsCached,
      messagesCached,
      safeHtmlCached,
      skippedUnsafeHtmlCount,
      stoppedOnDiskFull: diskFullGuard.isDiskFull(),
      aborted: Boolean(signal?.aborted),
      failedSteps,
    };
  };

  if (!reference || /[\s\r\n#?/]/.test(reference)) {
    return makeResult('not_found');
  }
  if (shouldStop()) {
    return makeResult();
  }

  const setAndPersistQuery = async (queryKey: QueryKey, data: unknown): Promise<void> => {
    if (!queryClient || shouldStop()) {
      return;
    }
    queryClient.setQueryData(queryKey, data);
    if (onPersistQueryKey) {
      await diskFullGuard.run(() => onPersistQueryKey(queryKey));
    }
  };

  // 1. Resolve opaque push reference to identify the notified message or thread.
  try {
    const refRes = await apiClient.GET('/api/v1/push/notifications/{id}', {
      params: {
        path: { id: reference },
        query: { type: 'mail' },
      },
      signal,
    });
    if (shouldStop()) {
      return makeResult();
    }
    if (refRes.response.status === 426) {
      const details = await parseAppTooOldResponse(refRes.response);
      onAppTooOld?.(details);
      return makeResult('app_too_old');
    }
    if (refRes.response.status === 401) {
      return makeResult('unauthorized');
    }
    if (refRes.response.status === 404 || refRes.response.status === 410) {
      // Push still signaled new mail even if the ref expired/was pruned; keep
      // going to refresh the Inbox list, then report `not_found`.
      referenceNotFound = true;
    } else if (!refRes.response.ok || !refRes.data) {
      failedSteps.push('push:reference');
      return makeResult('failed');
    } else {
      const detail = refRes.data;
      notificationResolved = Boolean(detail.resolved);
      const resolvedTarget = resolvePushTargetFields({
        url: detail.url,
        target_kind: detail.target_kind,
        target_id: detail.target_id,
        event_type: detail.event_type ?? detail.type ?? 'mail',
      });
      if (resolvedTarget?.kind === 'email-message') {
        resolvedMessageId = resolvedTarget.id;
      } else if (resolvedTarget?.kind === 'email-thread') {
        resolvedThreadId = resolvedTarget.id;
      } else if (typeof detail.id === 'string' && detail.id.trim()) {
        const fallbackId = detail.id.trim();
        if (fallbackId.startsWith('thr_')) {
          resolvedThreadId = fallbackId;
        } else {
          resolvedMessageId = fallbackId;
        }
      }
    }
  } catch {
    if (shouldStop()) {
      return makeResult();
    }
    failedSteps.push('push:reference');
    return makeResult('failed');
  }

  if (shouldStop()) {
    return makeResult();
  }

  // 2. Sync Inbox list + folder counts into cache.db (and QueryClient when mounted).
  try {
    const foldersRes = await apiClient.GET('/api/v1/mail/folders', { signal });
    if (shouldStop()) {
      return makeResult();
    }
    if (foldersRes.response.ok && foldersRes.data?.items) {
      await setAndPersistQuery(MAIL_QUERY_KEYS.folders, foldersRes.data.items);
    }
  } catch {
    if (shouldStop()) {
      return makeResult();
    }
    // Folder metadata refresh is best-effort and never blocks Inbox/message prefetch.
  }

  if (shouldStop()) {
    return makeResult();
  }

  const grouping = resolveGroupingPreference(queryClient, options.isGrouped);
  const existingInboxKeys: QueryKey[] = queryClient
    ? queryClient
        .getQueryCache()
        .findAll({
          predicate: (q) => {
            const [root, kind, sel] = q.queryKey as readonly unknown[];
            return root === 'mail' && kind === 'list' && sel === DEFAULT_INBOX_KEY;
          },
        })
        .map((q) => q.queryKey)
    : [];
  const targetInboxKeys: QueryKey[] =
    existingInboxKeys.length > 0
      ? existingInboxKeys
      : [MAIL_QUERY_KEYS.list(DEFAULT_INBOX_KEY, grouping, 'default')];

  for (const inboxKey of targetInboxKeys) {
    if (shouldStop()) {
      return makeResult();
    }
    const [, , , modeRaw, sortRaw] = inboxKey as readonly unknown[];
    const keyGrouping = modeRaw === 'flat' ? false : true;
    const keySort: MailListSort = sortRaw === 'newest' ? 'newest' : 'default';
    try {
      const pageRes = await diskFullGuard.run(() =>
        fetchMailListPage(apiClient, {
          selection: { kind: 'unified', id: 'all_inboxes' },
          grouping: keyGrouping,
          sort: keySort,
          signal,
          cacheStore,
          queryClient,
          capabilities: options.capabilities,
        }),
      );
      if (!pageRes.ok || shouldStop()) {
        return makeResult();
      }
      inboxSynced = true;
      const existingInbox =
        queryClient?.getQueryData<InfiniteData<MailListPageResult, string | undefined>>(inboxKey);
      if (existingInbox && existingInbox.pages.length > 1) {
        // User scrolled past page 1 before backgrounding: preserve their loaded
        // pages in memory (marking stale for next focus) while page 1 is already
        // persisted into cache.db above.
        void queryClient?.invalidateQueries({
          queryKey: inboxKey,
          exact: true,
          refetchType: 'none',
        });
      } else {
        const infiniteData: InfiniteData<MailListPageResult, string | undefined> = {
          pages: [pageRes.value],
          pageParams: [undefined],
        };
        await setAndPersistQuery(inboxKey, infiniteData);
      }
    } catch {
      if (shouldStop()) {
        return makeResult();
      }
      failedSteps.push('mail:all_inboxes');
    }
  }

  if (shouldStop()) {
    return makeResult();
  }
  if (referenceNotFound) {
    return makeResult('not_found');
  }
  if (notificationResolved) {
    return makeResult();
  }

  // 3. Prefetch target message JSON, parent conversation JSON, and safe load_remote=false HTML.
  const warmed = await warmPushMailTarget({
    apiClient,
    cacheStore,
    queryClient,
    instanceUrl,
    getAccessToken,
    fetchImpl,
    protocolRevision,
    signal,
    hasMailViewSummaries,
    supportsInlineCid,
    nowIso,
    diskFullGuard,
    shouldStop,
    failedSteps,
    initialMessageId: resolvedMessageId,
    initialThreadId: resolvedThreadId,
  });
  resolvedMessageId = warmed.resolvedMessageId;
  resolvedThreadId = warmed.resolvedThreadId;
  conversationsCached = warmed.conversationsCached;
  messagesCached = warmed.messagesCached;
  safeHtmlCached = warmed.safeHtmlCached;
  skippedUnsafeHtmlCount = warmed.skippedUnsafeHtmlCount;

  return makeResult();
}

export interface PushMailFollowUpPrefetchResult {
  readonly status: PushNewMailPrefetchStatus;
  readonly reference: string;
  readonly resolvedFollowUpId: string | null;
  readonly resolvedMessageId: string | null;
  readonly resolvedThreadId: string | null;
  readonly notificationResolved: boolean;
  readonly followUpsSynced: boolean;
  readonly conversationsCached: number;
  readonly messagesCached: number;
  readonly safeHtmlCached: number;
  readonly skippedUnsafeHtmlCount: number;
  readonly stoppedOnDiskFull: boolean;
  readonly aborted: boolean;
  readonly failedSteps: readonly string[];
}

/**
 * Lightweight background Follow-up Reminder (`mail_followup`) visible-push
 * piggyback warm (#1407, ADR-0026, ADR-0034, ADR-0040):
 * 1. Resolves the opaque push `reference` via `GET /api/v1/push/notifications/{reference}?type=mail_followup`.
 * 2. Refreshes Follow-ups list (`/api/v1/mail/follow-ups`) and counts (`/api/v1/mail/follow-ups/counts`)
 *    into `cache.db` (and `QueryClient` if provided).
 * 3. When the follow-up references a sent message or thread, prefetches that message JSON,
 *    parent conversation JSON, and strictly blocked safe `load_remote=false` HTML into `cache.db`
 *    (never persisting signed remote-image proxy URLs or downloading attachments).
 */
export async function runPushMailFollowUpPrefetch(
  options: RunPushNewMailPrefetchOptions,
): Promise<PushMailFollowUpPrefetchResult> {
  const {
    apiClient,
    cacheStore,
    queryClient,
    instanceUrl,
    getAccessToken,
    fetchImpl,
    protocolRevision,
    signal,
    isForeground,
    onPersistQueryKey,
    onAppTooOld,
  } = options;
  const reference = options.reference.trim();
  const hasMailViewSummaries = hasCapability(
    options.capabilities,
    MOBILE_CAPABILITIES.MAIL_VIEW_SUMMARIES,
  );
  const supportsInlineCid = hasCapability(
    options.capabilities,
    MOBILE_CAPABILITIES.MAIL_HTML_INLINE_CID,
  );
  const nowMs = (options.now ?? Date.now)();
  const nowIso = new Date(nowMs).toISOString();
  const diskFullGuard: DiskFullGuard = options.diskFullGuard ?? createDiskFullGuard();
  const failedSteps: string[] = [];

  let resolvedFollowUpId: string | null = null;
  let resolvedMessageId: string | null = null;
  let resolvedThreadId: string | null = null;
  let notificationResolved = false;
  let referenceNotFound = false;
  let followUpsSynced = false;
  let conversationsCached = 0;
  let messagesCached = 0;
  let safeHtmlCached = 0;
  let skippedUnsafeHtmlCount = 0;

  const isForegroundActive = (): boolean => Boolean(isForeground?.());
  const shouldStop = (): boolean =>
    Boolean(signal?.aborted) || diskFullGuard.isDiskFull() || isForegroundActive();

  const makeResult = (
    overrideStatus?: PushNewMailPrefetchStatus,
  ): PushMailFollowUpPrefetchResult => {
    const status: PushNewMailPrefetchStatus =
      overrideStatus ??
      (isForegroundActive()
        ? 'deferred_foreground'
        : signal?.aborted
          ? 'aborted'
          : diskFullGuard.isDiskFull()
            ? 'disk_full'
            : failedSteps.length > 0
              ? 'failed'
              : 'completed');
    return {
      status,
      reference,
      resolvedFollowUpId,
      resolvedMessageId,
      resolvedThreadId,
      notificationResolved,
      followUpsSynced,
      conversationsCached,
      messagesCached,
      safeHtmlCached,
      skippedUnsafeHtmlCount,
      stoppedOnDiskFull: diskFullGuard.isDiskFull(),
      aborted: Boolean(signal?.aborted),
      failedSteps,
    };
  };

  if (!reference || /[\s\r\n#?/]/.test(reference)) {
    return makeResult('not_found');
  }
  if (shouldStop()) {
    return makeResult();
  }

  const setAndPersistQuery = async (queryKey: QueryKey, data: unknown): Promise<void> => {
    if (!queryClient || shouldStop()) {
      return;
    }
    queryClient.setQueryData(queryKey, data);
    if (onPersistQueryKey) {
      await diskFullGuard.run(() => onPersistQueryKey(queryKey));
    }
  };

  // 1. Resolve opaque push reference to identify the follow-up and its message/thread.
  try {
    const refRes = await apiClient.GET('/api/v1/push/notifications/{id}', {
      params: {
        path: { id: reference },
        query: { type: 'mail_followup' },
      },
      signal,
    });
    if (shouldStop()) {
      return makeResult();
    }
    if (refRes.response.status === 426) {
      const details = await parseAppTooOldResponse(refRes.response);
      onAppTooOld?.(details);
      return makeResult('app_too_old');
    }
    if (refRes.response.status === 401) {
      return makeResult('unauthorized');
    }
    if (refRes.response.status === 404 || refRes.response.status === 410) {
      referenceNotFound = true;
    } else if (!refRes.response.ok || !refRes.data) {
      failedSteps.push('push:reference');
      return makeResult('failed');
    } else {
      const detail = refRes.data;
      notificationResolved = Boolean(detail.resolved);
      if (typeof detail.id === 'string' && detail.id.trim().startsWith('mfu_')) {
        resolvedFollowUpId = detail.id.trim();
      } else if (
        typeof detail.target_id === 'string' &&
        detail.target_id.trim().startsWith('mfu_')
      ) {
        resolvedFollowUpId = detail.target_id.trim();
      }
      const resolvedTarget = resolvePushTargetFields({
        url: detail.url,
        target_kind: detail.target_kind,
        target_id: detail.target_id,
        event_type: detail.event_type ?? detail.type ?? 'mail_followup',
      });
      if (resolvedTarget?.kind === 'email-message') {
        resolvedMessageId = resolvedTarget.id;
      } else if (resolvedTarget?.kind === 'email-thread') {
        resolvedThreadId = resolvedTarget.id;
      }
    }
  } catch {
    if (shouldStop()) {
      return makeResult();
    }
    failedSteps.push('push:reference');
    return makeResult('failed');
  }

  if (shouldStop()) {
    return makeResult();
  }

  const warmResolvedMailTarget = async (): Promise<void> => {
    if (shouldStop() || referenceNotFound || notificationResolved) {
      return;
    }
    if (!resolvedMessageId && !resolvedThreadId) {
      return;
    }
    const warmed = await warmPushMailTarget({
      apiClient,
      cacheStore,
      queryClient,
      instanceUrl,
      getAccessToken,
      fetchImpl,
      protocolRevision,
      signal,
      hasMailViewSummaries,
      supportsInlineCid,
      nowIso,
      diskFullGuard,
      shouldStop,
      failedSteps,
      initialMessageId: resolvedMessageId,
      initialThreadId: resolvedThreadId,
    });
    resolvedMessageId = warmed.resolvedMessageId;
    resolvedThreadId = warmed.resolvedThreadId;
    conversationsCached += warmed.conversationsCached;
    messagesCached += warmed.messagesCached;
    safeHtmlCached += warmed.safeHtmlCached;
    skippedUnsafeHtmlCount += warmed.skippedUnsafeHtmlCount;
  };

  // 2. When the push reference already identifies a sent message or thread, warm
  //    that exact target FIRST before refreshing follow-ups lists and counts so
  //    an immediate tap or wake expiry still lands on a hot SQLite record.
  let warmedTarget = false;
  if (!referenceNotFound && !notificationResolved && (resolvedMessageId || resolvedThreadId)) {
    await warmResolvedMailTarget();
    warmedTarget = true;
  }

  if (shouldStop()) {
    return makeResult();
  }

  // 3. Refresh Follow-ups list into cache.db + QueryClient.
  let followUpItems: readonly {
    readonly id?: string;
    readonly sent_message_id?: string;
    readonly thread_id?: string;
  }[] = [];
  try {
    const followUpsRes = await apiClient.GET('/api/v1/mail/follow-ups', { signal });
    if (shouldStop()) {
      return makeResult();
    }
    if (followUpsRes.response.ok && followUpsRes.data) {
      await writeCachedMailFollowUps(cacheStore, followUpsRes.data, {
        diskFullGuard,
        now: nowIso,
      });
      if (diskFullGuard.isDiskFull()) {
        return makeResult();
      }
      followUpsSynced = true;
      followUpItems = [...(followUpsRes.data.due ?? []), ...(followUpsRes.data.waiting ?? [])];
      await setAndPersistQuery(MAIL_QUERY_KEYS.followUps, followUpsRes.data);
    } else if (followUpsRes.response.status !== 404) {
      failedSteps.push('mail:follow_ups');
    }
  } catch {
    if (shouldStop()) {
      return makeResult();
    }
    failedSteps.push('mail:follow_ups');
  }

  // If the push detail only carried `mfu_...`, locate its sent message / thread from
  // the refreshed list and warm it immediately before badge counts.
  if (!warmedTarget && !referenceNotFound && !notificationResolved && !shouldStop()) {
    if (!resolvedMessageId && !resolvedThreadId && resolvedFollowUpId) {
      const matched = followUpItems.find((item) => item.id === resolvedFollowUpId);
      if (matched?.sent_message_id?.trim()) {
        resolvedMessageId = matched.sent_message_id.trim();
      }
      if (matched?.thread_id?.trim()) {
        resolvedThreadId = matched.thread_id.trim();
      }
    }
    await warmResolvedMailTarget();
  }

  if (!shouldStop()) {
    try {
      const countsRes = await apiClient.GET('/api/v1/mail/follow-ups/counts', { signal });
      if (!shouldStop() && countsRes.response.ok && countsRes.data) {
        await writeCachedMailFollowUpCounts(cacheStore, countsRes.data, {
          diskFullGuard,
          now: nowIso,
        });
        await setAndPersistQuery(MAIL_QUERY_KEYS.followUpCounts, countsRes.data);
      }
    } catch {
      if (shouldStop()) {
        return makeResult();
      }
      // Best-effort badge counts refresh; never blocks item warming.
    }
  }

  if (shouldStop()) {
    return makeResult();
  }
  if (referenceNotFound) {
    return makeResult('not_found');
  }

  return makeResult();
}
