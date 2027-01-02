import type { OutpostApiClient } from '@outpost/api-client';

import { MOBILE_CAPABILITIES, hasCapability, type CapabilitySource } from '../../auth/capabilities';
import type { AppPreferencesSnapshot } from '../../core/runtime/app-stores';
import {
  DEFAULT_MOBILE_MAIL_LOCAL_COPY_WINDOW_DAYS,
  MAIL_PREFETCH_PAGE_SIZE,
  MOBILE_MAIL_PREFETCH_MAX_DAYS,
  SHORT_BUDGET_NEWEST_CONVERSATION_LIMIT,
  SHORT_BUDGET_NEWEST_MESSAGE_LIMIT,
  containsRemoteImageProxyUrl,
  isSafeBlockedMailHtmlDocument,
  mailFolderBackfillStateKey,
  orderMailViews,
  parseMailTimestampMs,
  resolveEffectiveMailLatestAt,
  resolveMobileMailPrefetchCutoffMs,
  resolveMobileMailPrefetchWindowDays,
  type MailAccountResource,
  type MailCachedConversationInput,
  type MailCachedConversationRecord,
  type MailCachedMessageInput,
  type MailConversation,
  type MailConversationMessage,
  type MailConversationSummary,
  type MailDraftsViewPage,
  type MailFolderResource,
  type MailFollowUpCounts,
  type MailFollowUpListResponse,
  type MailListPageResult,
  type MailListSort,
  type MailMessageDetail,
  type MailOutboxResource,
  type MailPrefetchBudget,
  type MailScheduledPage,
  type MailSnoozeCounts,
  type MailVIPListResponse,
  type MailViewResource,
} from '../../mail/domain';
import { isDiskFullError, type DiskFullGuard } from '../../storage/disk-full';
import { readCacheValue, writeCacheValueEnvelope } from '../core/cache-values';
import type { StoreCoreBundle } from '../core/index';
import { createLinkedAbortSignal } from '../core/reconcile-coordinator';
import type { FenceToken } from '../core/tombstone-fence';
import {
  MailRequestError,
  type MailFetchOperations,
  type MailStoreApiClientMode,
} from './mail-fetch';
import type { MailReader } from './mail-reads';
import type { MailSearchIndexer } from './mail-search-index';
import { MAIL_WRITE_LANE, dedupeMailIds, type MailSqliteWriter } from './mail-sqlite';
import type { MailWriteEpochTracker } from './mail-write-epoch';

export {
  DEFAULT_MOBILE_MAIL_LOCAL_COPY_WINDOW_DAYS,
  MAIL_PREFETCH_PAGE_SIZE,
  MOBILE_MAIL_PREFETCH_MAX_DAYS,
  SHORT_BUDGET_NEWEST_CONVERSATION_LIMIT,
  SHORT_BUDGET_NEWEST_MESSAGE_LIMIT,
  resolveMobileMailPrefetchCutoffMs,
  resolveMobileMailPrefetchWindowDays,
  type MailPrefetchBudget,
};

const FOLDER_PRIORITY_ORDER: readonly string[] = ['inbox', 'sent', 'drafts', 'snoozed', 'archive'];

const LOW_PRIORITY_ROLES: ReadonlySet<string> = new Set(['trash', 'spam']);

const SKIP_EMPTY_VIEW_ROLES: ReadonlySet<string> = new Set(['drafts', 'trash', 'spam']);

interface FolderBackfillState {
  readonly resumeCursor: string | null;
  readonly completedWindowDays: number | null;
  readonly headIncomplete?: boolean;
  readonly updatedAt: string;
}

interface FolderScanEntry {
  readonly account: MailAccountResource;
  readonly folder: MailFolderResource;
  readonly windowDays: number;
  readonly cutoffMs: number;
}

interface PendingShortHydrationItem {
  readonly item: MailConversationSummary;
  readonly cutoffMs: number;
  readonly pageFenceToken: FenceToken;
  readonly folderId: string;
  readonly existingBeforeUpsert: MailCachedConversationRecord<
    MailConversationSummary,
    MailConversation
  > | null;
  readonly includeTrash: boolean;
  readonly skipAuthoritativeEmptyViews: boolean;
}

/** Explicit Inbox list variant (`grouping` + `sort`) to refresh in Step 2. */
export interface MailPrefetchInboxTarget {
  readonly grouping: boolean;
  readonly sort: MailListSort;
}

/**
 * Incremental step payload emitted right after each completed step of
 * `prefetchBackground` so thin snapshot-bridge adapters can update in-memory
 * caches (`QueryClient`), record `latestSeq`, and persist compact launch
 * snapshots immediately without re-reading SQLite.
 */
export type MailBackgroundPrefetchStepEvent =
  | {
      readonly kind: 'accounts';
      readonly items: readonly MailAccountResource[];
      readonly latestSeq: string | null;
    }
  | {
      readonly kind: 'folders';
      readonly items: readonly MailFolderResource[];
      readonly latestSeq: string | null;
    }
  | {
      readonly kind: 'views';
      readonly items: readonly MailViewResource[];
      readonly latestSeq: string | null;
    }
  | {
      readonly kind: 'follow_up_counts';
      readonly counts: MailFollowUpCounts;
      readonly latestSeq: string | null;
    }
  | {
      readonly kind: 'snooze_counts';
      readonly counts: MailSnoozeCounts;
      readonly latestSeq: string | null;
    }
  | {
      readonly kind: 'vips';
      readonly vips: MailVIPListResponse;
      readonly latestSeq: string | null;
    }
  | {
      readonly kind: 'follow_ups';
      readonly followUps: MailFollowUpListResponse;
      readonly latestSeq: string | null;
    }
  | {
      readonly kind: 'drafts_view';
      readonly page: MailDraftsViewPage;
      readonly latestSeq: string | null;
    }
  | {
      readonly kind: 'scheduled';
      readonly page: MailScheduledPage;
      readonly latestSeq: string | null;
    }
  | {
      readonly kind: 'outbox';
      readonly items: readonly MailOutboxResource[];
      readonly latestSeq: string | null;
    }
  | {
      readonly kind: 'inbox_page';
      readonly grouping: boolean;
      readonly sort: MailListSort;
      readonly page: MailListPageResult;
      readonly latestSeq: string | null;
    }
  | {
      readonly kind: 'mail_view_page';
      readonly viewId: string;
      readonly grouping: boolean;
      readonly sort: MailListSort;
      readonly page: MailListPageResult;
      readonly latestSeq: string | null;
    };

export interface MailBackgroundPrefetchOptions {
  /** `'short'` daytime burst vs. `'full'` periodic sweep (defaults to `'full'`). */
  readonly budget?: MailPrefetchBudget;
  /** Optional server-capability override; defaults to `deps.getCapabilities?.()`. */
  readonly capabilities?: CapabilitySource;
  /**
   * Explicit conversation grouping override. Defaults to
   * `ctx.getPreferences().mail_conversation_grouping` (fallback `true`).
   */
  readonly isGrouped?: boolean;
  /**
   * Explicit hidden Mail View IDs override. Defaults to
   * `ctx.getPreferences().mail_hidden_views` (fallback `[]`).
   */
  readonly hiddenMailViews?: readonly string[];
  /**
   * Optional explicit Inbox list variants to refresh in Step 2 (for example
   * active `QueryClient` keys from a foreground thin bridge). Defaults to
   * `[{ grouping: resolvedGrouping, sort: 'default' }]`.
   */
  readonly inboxTargets?: readonly MailPrefetchInboxTarget[];
  /** API client lane override (defaults to `'background'`). */
  readonly client?: MailStoreApiClientMode;
  readonly signal?: AbortSignal;
  /** Optional clock override (ISO string, epoch ms, or factory returning ms/ISO). */
  readonly now?: string | number | (() => number | string);
  /** Per-run `DiskFullGuard` override (defaults to `deps.core.createDiskFullGuard()`). */
  readonly diskFullGuard?: DiskFullGuard;
  /** Optional pre-captured rebuild generation override (defaults to `core.queue.captureGeneration()`). */
  readonly expectedGeneration?: number;
  /** Optional targeted thread IDs to force-refresh immediately (e.g. foreground delta catch-up). */
  readonly targetThreadIds?: readonly string[];
  /** Optional targeted message IDs to force-refresh immediately (e.g. foreground delta catch-up). */
  readonly targetMessageIds?: readonly string[];
  /** Incremental callback fired after each completed metadata, Inbox, or Mail View step. */
  readonly onStep?: (event: MailBackgroundPrefetchStepEvent) => void | Promise<void>;
}

export interface MailBackgroundPrefetchResult {
  readonly budget: MailPrefetchBudget;
  readonly accountsProcessed: number;
  readonly foldersScanned: number;
  readonly mailViewsPrefetched: number;
  readonly conversationsCached: number;
  readonly messagesCached: number;
  readonly safeHtmlCached: number;
  readonly skippedUnsafeHtmlCount: number;
  readonly prunedConversations: number;
  readonly prunedMessages: number;
  readonly sweptOrphanLegacyHtmlKeys: number;
  readonly stoppedOnDiskFull: boolean;
  readonly aborted: boolean;
  readonly staleGeneration: boolean;
  readonly failedSteps: readonly string[];
}

export interface MailPrefetchDeps {
  readonly core: StoreCoreBundle;
  readonly userId: string;
  readonly writeEpoch: MailWriteEpochTracker;
  readonly apiClient: OutpostApiClient;
  readonly backgroundApiClient: OutpostApiClient;
  readonly fetches: MailFetchOperations;
  readonly reader: MailReader;
  readonly sqlite: MailSqliteWriter;
  readonly searchIndexer: MailSearchIndexer;
  readonly getCapabilities?: () => CapabilitySource;
  readonly getPreferences?: () => Promise<AppPreferencesSnapshot>;
  readonly onBackgroundError?: (error: unknown) => void;
}

export interface MailPrefetchOperations {
  readonly prefetchBackground: (
    options?: MailBackgroundPrefetchOptions,
  ) => Promise<MailBackgroundPrefetchResult>;
}

type EmitStepOutcome = 'ok' | 'disk_full' | 'stopped';

// -----------------------------------------------------------------------------
// Pure helpers
// -----------------------------------------------------------------------------

function resolveNowMs(now: MailBackgroundPrefetchOptions['now']): number {
  if (typeof now === 'number' && Number.isFinite(now)) {
    return now;
  }
  if (typeof now === 'string') {
    const parsed = Date.parse(now);
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  if (typeof now === 'function') {
    const value = now();
    if (typeof value === 'number' && Number.isFinite(value)) {
      return value;
    }
    if (typeof value === 'string') {
      const parsed = Date.parse(value);
      if (Number.isFinite(parsed)) {
        return parsed;
      }
    }
  }
  return Date.now();
}

function selectApiClient(
  deps: Pick<MailPrefetchDeps, 'apiClient' | 'backgroundApiClient'>,
  clientMode: MailStoreApiClientMode,
): OutpostApiClient {
  return clientMode === 'background' ? deps.backgroundApiClient : deps.apiClient;
}

function isSkipEmptyViewRole(role: string | undefined): boolean {
  if (!role) {
    return false;
  }
  return SKIP_EMPTY_VIEW_ROLES.has(role.trim().toLowerCase());
}

function isTrashOrSpamRole(role: string | undefined): boolean {
  if (!role) {
    return false;
  }
  return LOW_PRIORITY_ROLES.has(role.trim().toLowerCase());
}

function folderPriorityRank(folder: MailFolderResource): number {
  const role = (folder.role ?? '').trim().toLowerCase();
  const idx = FOLDER_PRIORITY_ORDER.indexOf(role);
  if (idx >= 0) {
    return idx;
  }
  if (LOW_PRIORITY_ROLES.has(role)) {
    return role === 'trash' ? 100 : 101;
  }
  return 50;
}

function sortFoldersForBackfill(folders: readonly MailFolderResource[]): MailFolderResource[] {
  return folders
    .filter((folder) => folder.selectable)
    .slice()
    .sort((a, b) => {
      const rankDiff = folderPriorityRank(a) - folderPriorityRank(b);
      if (rankDiff !== 0) {
        return rankDiff;
      }
      return a.display_name.localeCompare(b.display_name, undefined, { sensitivity: 'base' });
    });
}

function dedupeInboxTargets(
  targets: readonly MailPrefetchInboxTarget[],
): MailPrefetchInboxTarget[] {
  const seen = new Set<string>();
  const out: MailPrefetchInboxTarget[] = [];
  for (const target of targets) {
    const sort: MailListSort = target.sort === 'newest' ? 'newest' : 'default';
    const grouping = Boolean(target.grouping);
    const key = `${grouping ? 'grouped' : 'flat'}:${sort}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    out.push({ grouping, sort });
  }
  return out;
}

async function resolveMailPreferences(
  deps: Pick<MailPrefetchDeps, 'getPreferences'>,
  options: Pick<MailBackgroundPrefetchOptions, 'isGrouped' | 'hiddenMailViews'> | undefined,
  signal: AbortSignal | undefined,
): Promise<{ readonly isGrouped: boolean; readonly hiddenMailViews: readonly string[] }> {
  const hasExplicitGrouping = options?.isGrouped !== undefined;
  const hasExplicitHidden = options?.hiddenMailViews !== undefined;

  if (hasExplicitGrouping && hasExplicitHidden) {
    return {
      isGrouped: options.isGrouped!,
      hiddenMailViews: options.hiddenMailViews!,
    };
  }

  let prefs: AppPreferencesSnapshot | null = null;
  if (deps.getPreferences && !signal?.aborted) {
    let onAbort: (() => void) | undefined;
    const abortPromise = signal
      ? new Promise<null>((resolve) => {
          onAbort = () => resolve(null);
          signal.addEventListener('abort', onAbort, { once: true });
        })
      : null;
    try {
      const prefsPromise = deps.getPreferences().catch(() => null);
      prefs = abortPromise ? await Promise.race([prefsPromise, abortPromise]) : await prefsPromise;
    } finally {
      if (signal && onAbort) {
        signal.removeEventListener('abort', onAbort);
      }
    }
  }

  const isGrouped = hasExplicitGrouping
    ? options!.isGrouped!
    : typeof prefs?.mail_conversation_grouping === 'boolean'
      ? prefs.mail_conversation_grouping
      : true;

  const hiddenMailViews = hasExplicitHidden
    ? options!.hiddenMailViews!
    : Array.isArray(prefs?.mail_hidden_views)
      ? prefs.mail_hidden_views.filter((v): v is string => typeof v === 'string')
      : [];

  return { isGrouped, hiddenMailViews };
}

function conversationToCacheInput(
  conv: MailConversationSummary,
  folderId: string,
  mergeFolderIds: boolean,
  options?: {
    readonly viewId?: string;
    readonly hasMailViewSummaries?: boolean;
    readonly skipAuthoritativeEmptyViews?: boolean;
  },
): MailCachedConversationInput {
  const effective = resolveEffectiveMailLatestAt(conv.latest_at, conv.sort_at);
  const activeViewId = options?.viewId?.trim() || '';
  const hasSummaryViews = Array.isArray(conv.views);
  let viewIds: readonly string[] | undefined;
  let mergeViewIds: boolean | undefined;

  if (activeViewId) {
    if (hasSummaryViews) {
      viewIds = Array.from(new Set([activeViewId, ...(conv.views ?? [])]));
      mergeViewIds = false;
    } else {
      viewIds = [activeViewId];
      mergeViewIds = true;
    }
  } else if (hasSummaryViews) {
    viewIds = conv.views ?? [];
    mergeViewIds = false;
  } else if (options?.hasMailViewSummaries && !options?.skipAuthoritativeEmptyViews) {
    viewIds = [];
    mergeViewIds = false;
  }

  return {
    threadId: conv.id,
    accountId: conv.account_id,
    primaryFolderId: folderId || undefined,
    folderIds: folderId ? [folderId] : undefined,
    mergeFolderIds,
    ...(viewIds !== undefined ? { viewIds, mergeViewIds } : {}),
    subject: conv.subject || '',
    latestAt: effective.iso,
    latestAtMs: effective.ms,
    isRead: conv.is_read,
    isFlagged: conv.is_flagged,
    summary: conv,
  };
}

function isConversationCacheUpToDate(
  cached: MailCachedConversationRecord<MailConversationSummary, MailConversation> | null,
  summary: MailConversationSummary,
): boolean {
  if (!cached || !cached.detail) {
    return false;
  }
  const detailMsgs = cached.detail.messages ?? [];
  if (summary.latest_message_id && !detailMsgs.some((m) => m.id === summary.latest_message_id)) {
    return false;
  }
  if (typeof summary.message_count === 'number' && summary.message_count > detailMsgs.length) {
    return false;
  }
  const incomingLatestMs = Math.max(
    parseMailTimestampMs(summary.latest_at),
    parseMailTimestampMs(summary.sort_at),
  );
  if (incomingLatestMs > 0 && incomingLatestMs > cached.latestAtMs) {
    return false;
  }
  if (
    summary.latest_message_id &&
    cached.summary?.latest_message_id &&
    summary.latest_message_id !== cached.summary.latest_message_id
  ) {
    return false;
  }
  if (typeof summary.is_read === 'boolean' && summary.is_read !== cached.isRead) {
    return false;
  }
  if (typeof summary.is_flagged === 'boolean' && summary.is_flagged !== cached.isFlagged) {
    return false;
  }
  if (detailMsgs.length > 0) {
    if (
      typeof summary.is_read === 'boolean' &&
      summary.is_read !== detailMsgs.every((m) => m.is_read)
    ) {
      return false;
    }
    if (
      typeof summary.is_flagged === 'boolean' &&
      summary.is_flagged !== detailMsgs.some((m) => m.is_flagged)
    ) {
      return false;
    }
  }
  return true;
}

function findNewestConversationTimestamp(messages: readonly MailConversationMessage[]): {
  readonly iso: string;
  readonly ms: number;
} {
  let bestIso = '';
  let bestMs = 0;
  for (const msg of messages) {
    const effective = resolveEffectiveMailLatestAt(msg.received_at, msg.sort_at);
    if (effective.ms > bestMs || (!bestIso && effective.iso)) {
      bestMs = effective.ms;
      bestIso = effective.iso;
    }
  }
  return { iso: bestIso, ms: bestMs };
}

function isFolderBackfillStateRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// -----------------------------------------------------------------------------
// Main background prefetch entry point
// -----------------------------------------------------------------------------

/**
 * Store-owned 5-step Mail background prefetch (`Spec #1778`, `ADR-0034`, `ADR-0036`):
 *
 * 1. Metadata & counts (accounts, folders, Mail Views, follow-up counts, snooze counts,
 *    VIPs, plus follow-ups, drafts view, scheduled, and outbox on non-targeted runs).
 * 2. Launch Inbox (`unified:all_inboxes`) page 1 (grouped or flat per `getPreferences()`).
 * 3. Visible Mail Views page 1 (honoring `mail_hidden_views` and `mail_view_summaries`).
 * 4. Targeted delta refresh + `full`-only per-account retention pruning & cross-account
 *    orphaned legacy `mail:html:*` sweep (using the minimum/longest-window safe cutoff).
 * 5. Fair multi-account Inbox-first folder backfill with per-page fresh `fenceToken`
 *    capture, Drafts/Trash/Spam `skipAuthoritativeEmptyViews` preservation, `short`
 *    15-conversation / 25-message round-robin caps, `mail:prefetch:folder:<folderId>`
 *    resume cursor & window expansion, and ADR-0034 strictly blocked safe-HTML prefetch.
 *
 * Strictly React-free and `QueryClient`-free. Halts cleanly on `signal`,
 * `teardownSignal`, rebuild-generation mismatch, or a tripped per-run `DiskFullGuard`
 * without latching the session.
 */
export async function prefetchMailBackground(
  deps: MailPrefetchDeps,
  options?: MailBackgroundPrefetchOptions,
): Promise<MailBackgroundPrefetchResult> {
  const budget: MailPrefetchBudget = options?.budget ?? 'full';
  const clientMode: MailStoreApiClientMode = options?.client ?? 'background';
  const folderApiClient = selectApiClient(deps, clientMode);
  const effectiveCapabilities =
    options?.capabilities !== undefined ? options.capabilities : deps.getCapabilities?.();
  const hasMailViewSummaries = hasCapability(
    effectiveCapabilities,
    MOBILE_CAPABILITIES.MAIL_VIEW_SUMMARIES,
  );
  const nowMs = resolveNowMs(options?.now);
  const nowIso = new Date(nowMs).toISOString();
  const diskFullGuard = options?.diskFullGuard ?? deps.core.createDiskFullGuard();
  const runGeneration = options?.expectedGeneration ?? deps.core.queue.captureGeneration();
  const linked = createLinkedAbortSignal(options?.signal, deps.core.teardownSignal);
  const signal = linked.signal;

  const failedSteps: string[] = [];
  const folderRoleById = new Map<string, string>();
  let accountsProcessed = 0;
  let foldersScanned = 0;
  let mailViewsPrefetched = 0;
  let conversationsCached = 0;
  let messagesCached = 0;
  let safeHtmlCached = 0;
  let skippedUnsafeHtmlCount = 0;
  let prunedConversations = 0;
  let prunedMessages = 0;
  let sweptOrphanLegacyHtmlKeys = 0;
  let latchedAborted = false;

  const isStaleGeneration = (): boolean => deps.core.cache.getRebuildGeneration() !== runGeneration;
  const isAborted = (): boolean => {
    if (latchedAborted) {
      return true;
    }
    if (Boolean(signal?.aborted) || deps.core.queue.isTearingDown()) {
      latchedAborted = true;
      return true;
    }
    return false;
  };
  const isDiskFull = (): boolean => diskFullGuard.isDiskFull();
  const shouldStop = (): boolean => isAborted() || isStaleGeneration() || isDiskFull();

  const hasNormalFolderLink = (
    record: MailCachedConversationRecord<MailConversationSummary, MailConversation> | null,
  ): boolean => {
    if (!record) {
      return false;
    }
    const folderIds = dedupeMailIds([record.primaryFolderId, ...record.folderIds]);
    return folderIds.some((fid) => !isTrashOrSpamRole(folderRoleById.get(fid)));
  };

  const makeResult = (overrides?: {
    readonly stoppedOnDiskFull?: boolean;
    readonly staleGeneration?: boolean;
  }): MailBackgroundPrefetchResult => ({
    budget,
    accountsProcessed,
    foldersScanned,
    mailViewsPrefetched,
    conversationsCached,
    messagesCached,
    safeHtmlCached,
    skippedUnsafeHtmlCount,
    prunedConversations,
    prunedMessages,
    sweptOrphanLegacyHtmlKeys,
    stoppedOnDiskFull: overrides?.stoppedOnDiskFull ?? isDiskFull(),
    aborted: isAborted(),
    staleGeneration: overrides?.staleGeneration ?? isStaleGeneration(),
    failedSteps,
  });

  const emitStep = async (event: MailBackgroundPrefetchStepEvent): Promise<EmitStepOutcome> => {
    if (shouldStop()) {
      return isDiskFull() ? 'disk_full' : 'stopped';
    }
    if (!options?.onStep) {
      return 'ok';
    }
    let onAbort: (() => void) | undefined;
    try {
      const stepPromise = diskFullGuard.run(async () => {
        await options.onStep?.(event);
      });
      if (!signal) {
        const res = await stepPromise;
        if (!res.ok || isDiskFull()) {
          return 'disk_full';
        }
        return shouldStop() ? 'stopped' : 'ok';
      }
      const abortToken = Symbol('step-abort');
      const abortPromise = new Promise<typeof abortToken>((resolve) => {
        if (signal.aborted) {
          resolve(abortToken);
          return;
        }
        onAbort = () => resolve(abortToken);
        signal.addEventListener('abort', onAbort, { once: true });
      });
      const raced = await Promise.race([stepPromise, abortPromise]);
      if (raced === abortToken) {
        // Prevent an unhandled rejection if the abandoned callback rejects later.
        void stepPromise.catch(() => undefined);
        latchedAborted = true;
        return 'stopped';
      }
      if (!raced.ok || isDiskFull()) {
        return 'disk_full';
      }
      return shouldStop() ? 'stopped' : 'ok';
    } catch (error) {
      if (isDiskFullError(error) || isDiskFull()) {
        return 'disk_full';
      }
      deps.onBackgroundError?.(error);
      failedSteps.push(`onStep:${event.kind}`);
      return shouldStop() ? 'stopped' : 'ok';
    } finally {
      if (signal && onAbort) {
        signal.removeEventListener('abort', onAbort);
      }
    }
  };

  const readFolderState = async (folderId: string): Promise<FolderBackfillState | null> => {
    try {
      const raw = await readCacheValue<Record<string, unknown>>(
        deps.core.cache,
        mailFolderBackfillStateKey(folderId),
        { validate: isFolderBackfillStateRecord },
      );
      if (!raw) {
        return null;
      }
      return {
        resumeCursor:
          typeof raw.resumeCursor === 'string' && raw.resumeCursor ? raw.resumeCursor : null,
        completedWindowDays:
          typeof raw.completedWindowDays === 'number' && Number.isFinite(raw.completedWindowDays)
            ? raw.completedWindowDays
            : null,
        headIncomplete: raw.headIncomplete === true,
        updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : '',
      };
    } catch {
      return null;
    }
  };

  const writeFolderState = async (folderId: string, state: FolderBackfillState): Promise<void> => {
    if (shouldStop()) {
      return;
    }
    try {
      await writeCacheValueEnvelope(deps.core.cache, mailFolderBackfillStateKey(folderId), state, {
        queue: deps.core.queue,
        laneKey: MAIL_WRITE_LANE,
        priority: 'background',
        expectedGeneration: runGeneration,
        signal,
        diskFullGuard,
        now: nowIso,
      });
    } catch (error) {
      if (!isDiskFullError(error) && !shouldStop()) {
        deps.onBackgroundError?.(error);
      }
    }
  };

  let shortHydratedMessageDetailsCount = 0;

  const hydrateMessageDetailAndHtml = async (
    messageId: string,
    knownMeta: {
      readonly threadId?: string;
      readonly accountId?: string;
      readonly folderId?: string;
      readonly dateIso?: string;
      readonly etag?: string;
      readonly hasHtml?: boolean;
      readonly isRead?: boolean;
      readonly isFlagged?: boolean;
      readonly forceRefresh?: boolean;
      readonly respectShortLimit?: boolean;
      readonly skipAuthoritativeEmptyViews?: boolean;
    },
    accountCutoffMs: number | null,
  ): Promise<{ readonly threadId: string | null; readonly hadError: boolean }> => {
    if (shouldStop()) {
      return { threadId: knownMeta.threadId ?? null, hadError: false };
    }
    const respectShortLimit = knownMeta.respectShortLimit !== false;
    if (
      budget === 'short' &&
      respectShortLimit &&
      shortHydratedMessageDetailsCount >= SHORT_BUDGET_NEWEST_MESSAGE_LIMIT
    ) {
      return { threadId: knownMeta.threadId ?? null, hadError: false };
    }

    const existing = await deps.reader
      .readCachedMessage<unknown, MailMessageDetail>(messageId)
      .catch(() => null);
    if (shouldStop()) {
      return { threadId: knownMeta.threadId ?? null, hadError: false };
    }

    const knownEtag = (knownMeta.etag ?? '').trim();
    const existingEtag = (existing?.detail?.etag ?? '').trim();
    const etagChanged = Boolean(knownEtag && existingEtag && knownEtag !== existingEtag);
    const flagsChanged = Boolean(
      existing?.detail &&
      ((knownMeta.isRead !== undefined && existing.detail.is_read !== knownMeta.isRead) ||
        (knownMeta.isFlagged !== undefined && existing.detail.is_flagged !== knownMeta.isFlagged)),
    );
    const needsDetail =
      Boolean(knownMeta.forceRefresh) || !existing?.detail || etagChanged || flagsChanged;
    const knownHasHtml = knownMeta.hasHtml ?? existing?.detail?.has_html;

    let effectiveDetail: MailMessageDetail | null = existing?.detail ?? null;
    let resolvedThreadId: string | null =
      effectiveDetail?.thread_id || existing?.threadId || knownMeta.threadId || null;
    let resolvedAccountId: string | null =
      effectiveDetail?.account_id || existing?.accountId || knownMeta.accountId || null;
    let resolvedFolderId: string | null =
      effectiveDetail?.folder_id || existing?.folderId || knownMeta.folderId || null;
    let hadError = false;
    let detailEtagChanged = etagChanged;

    if (needsDetail) {
      const detailFenceToken = deps.core.fences.captureFetchToken();
      try {
        const res = await deps.fetches.fetchMessageDetail({
          messageId,
          client: clientMode,
          priority: 'background',
          signal,
          diskFullGuard,
          expectedGeneration: runGeneration,
          fenceToken: detailFenceToken,
          capabilities: effectiveCapabilities,
          now: nowIso,
          persist: false,
        });
        if (shouldStop()) {
          return { threadId: resolvedThreadId, hadError };
        }
        if (res.notFound) {
          return { threadId: resolvedThreadId, hadError: false };
        }
        if (res.fromCache || !res.message || (res.status !== undefined && res.status >= 400)) {
          hadError = true;
        } else {
          const detail = res.message;
          if (existingEtag && detail.etag && detail.etag !== existingEtag) {
            detailEtagChanged = true;
          }
          effectiveDetail = detail;
          resolvedThreadId = detail.thread_id || resolvedThreadId;
          resolvedAccountId = detail.account_id || resolvedAccountId;
          resolvedFolderId = detail.folder_id || resolvedFolderId;

          const dateMs = parseMailTimestampMs(detail.received_at);
          if (accountCutoffMs !== null && dateMs > 0 && dateMs < accountCutoffMs) {
            return { threadId: resolvedThreadId, hadError: false };
          }

          const effectiveSkipEmptyViews =
            Boolean(knownMeta.skipAuthoritativeEmptyViews) ||
            isSkipEmptyViewRole(folderRoleById.get(detail.folder_id || resolvedFolderId || ''));
          const msgViewIds = Array.isArray(detail.views)
            ? detail.views
            : hasMailViewSummaries && !effectiveSkipEmptyViews
              ? []
              : undefined;
          const msgInput: MailCachedMessageInput = {
            messageId: detail.id,
            threadId: detail.thread_id || knownMeta.threadId || '',
            accountId: detail.account_id || knownMeta.accountId || '',
            folderId: detail.folder_id || knownMeta.folderId || '',
            dateIso: detail.received_at,
            dateMs,
            isRead: detail.is_read,
            isFlagged: detail.is_flagged,
            ...(msgViewIds !== undefined ? { viewIds: msgViewIds, mergeViewIds: false } : {}),
            detail,
          };

          const writeRes = await deps.sqlite.upsertMessages([msgInput], {
            priority: 'background',
            expectedGeneration: runGeneration,
            signal,
            diskFullGuard,
            writeToken: detailFenceToken,
            now: nowIso,
          });
          messagesCached += writeRes.writtenCount;
          if (!writeRes.ok || shouldStop()) {
            return { threadId: resolvedThreadId, hadError };
          }
          if (respectShortLimit) {
            shortHydratedMessageDetailsCount += 1;
          }
        }
      } catch (error) {
        if (isDiskFullError(error) || shouldStop()) {
          return { threadId: resolvedThreadId, hadError };
        }
        deps.onBackgroundError?.(error);
        hadError = true;
      }
    }

    const hasHtml = effectiveDetail?.has_html ?? knownHasHtml ?? false;
    const needsHtml =
      hasHtml && (!existing?.safeHtml || detailEtagChanged || Boolean(knownMeta.forceRefresh));
    if (!needsHtml || shouldStop()) {
      return { threadId: resolvedThreadId, hadError };
    }

    const htmlFenceToken = deps.core.fences.captureFetchToken();
    try {
      const htmlRes = await deps.fetches.fetchMessageHtml({
        messageId,
        loadRemote: false,
        threadId: resolvedThreadId,
        folderId: resolvedFolderId,
        accountId: resolvedAccountId,
        client: clientMode,
        priority: 'background',
        signal,
        diskFullGuard,
        expectedGeneration: runGeneration,
        fenceToken: htmlFenceToken,
        capabilities: effectiveCapabilities,
        now: nowIso,
        persist: true,
      });
      if (htmlRes.cacheWrite.skipReason === 'disk_full' || shouldStop()) {
        return { threadId: resolvedThreadId, hadError };
      }
      if (htmlRes.notFound) {
        return { threadId: resolvedThreadId, hadError };
      }
      if (
        htmlRes.html &&
        (htmlRes.cacheWrite.rejectedReason === 'invalid_document' ||
          htmlRes.cacheWrite.rejectedReason === 'load_remote_requested' ||
          !isSafeBlockedMailHtmlDocument(htmlRes.html) ||
          containsRemoteImageProxyUrl(htmlRes.html.html))
      ) {
        skippedUnsafeHtmlCount += 1;
        return { threadId: resolvedThreadId, hadError };
      }
      if (htmlRes.hasUnresolvedInlineImages) {
        hadError = true;
        return { threadId: resolvedThreadId, hadError };
      }
      if (htmlRes.cacheWrite.committed && htmlRes.cacheWrite.writtenCount > 0) {
        safeHtmlCached += 1;
      } else if (htmlRes.cacheWrite.status === 'failed') {
        hadError = true;
      }
    } catch (error) {
      if (isDiskFullError(error) || shouldStop()) {
        return { threadId: resolvedThreadId, hadError };
      }
      deps.onBackgroundError?.(error);
      hadError = true;
    }

    return { threadId: resolvedThreadId, hadError };
  };

  // Keyed by `<threadId>:normal` vs `<threadId>:trash` so hydrating a mixed
  // Inbox+Trash thread without `includeTrash` never suppresses its Trash copy.
  const hydratedThreadKeys = new Set<string>();
  let shortHydratedThreadsCount = 0;

  const isThreadAlreadyHydrated = (threadId: string, includeTrash: boolean): boolean => {
    if (hydratedThreadKeys.has(`${threadId}:trash`)) {
      return true;
    }
    return !includeTrash && hydratedThreadKeys.has(`${threadId}:normal`);
  };

  const markThreadHydrated = (
    threadId: string,
    includeTrash: boolean,
    respectShortLimit: boolean,
  ): void => {
    const wasHydratedAtAll =
      hydratedThreadKeys.has(`${threadId}:normal`) || hydratedThreadKeys.has(`${threadId}:trash`);
    hydratedThreadKeys.add(`${threadId}:${includeTrash ? 'trash' : 'normal'}`);
    if (respectShortLimit && !wasHydratedAtAll) {
      shortHydratedThreadsCount += 1;
    }
  };

  const hydrateConversationDetail = async (
    threadId: string,
    summary: MailConversationSummary | null,
    accountCutoffMs: number | null,
    opts?: {
      readonly existingBeforeUpsert?: MailCachedConversationRecord<
        MailConversationSummary,
        MailConversation
      > | null;
      readonly forceRefresh?: boolean;
      readonly respectShortLimit?: boolean;
      readonly includeTrash?: boolean;
      readonly fallbackToIncludeTrashOnNotFound?: boolean;
      readonly skipAuthoritativeEmptyViews?: boolean;
    },
  ): Promise<boolean> => {
    const includeTrash = Boolean(opts?.includeTrash);
    if (shouldStop() || (!opts?.forceRefresh && isThreadAlreadyHydrated(threadId, includeTrash))) {
      return false;
    }
    const respectShortLimit = opts?.respectShortLimit !== false;
    if (
      budget === 'short' &&
      respectShortLimit &&
      shortHydratedThreadsCount >= SHORT_BUDGET_NEWEST_CONVERSATION_LIMIT
    ) {
      return false;
    }

    const existing =
      opts?.existingBeforeUpsert !== undefined
        ? opts.existingBeforeUpsert
        : await deps.reader
            .readCachedConversation<MailConversationSummary, MailConversation>(threadId)
            .catch(() => null);
    if (shouldStop()) {
      return false;
    }

    let hadError = false;

    if (!opts?.forceRefresh && summary && isConversationCacheUpToDate(existing, summary)) {
      const existingMsgs = existing?.detail?.messages ?? [];
      for (const msg of existingMsgs) {
        if (shouldStop()) {
          return hadError;
        }
        const msgMs = parseMailTimestampMs(msg.received_at);
        if (accountCutoffMs !== null && msgMs > 0 && msgMs < accountCutoffMs) {
          continue;
        }
        const msgOutcome = await hydrateMessageDetailAndHtml(
          msg.id,
          {
            threadId: msg.thread_id || threadId,
            accountId: msg.account_id,
            folderId: msg.folder_id,
            dateIso: msg.received_at,
            etag: msg.etag,
            hasHtml: msg.has_html,
            isRead: msg.is_read,
            isFlagged: msg.is_flagged,
            respectShortLimit,
            skipAuthoritativeEmptyViews: opts?.skipAuthoritativeEmptyViews,
          },
          accountCutoffMs,
        );
        if (msgOutcome.hadError) {
          hadError = true;
        }
      }
      if (!hadError) {
        markThreadHydrated(threadId, includeTrash, respectShortLimit);
      }
      return hadError;
    }

    const convFenceToken = deps.core.fences.captureFetchToken();
    try {
      const res = await deps.fetches.fetchConversation({
        threadId,
        includeTrash,
        client: clientMode,
        priority: 'background',
        signal,
        diskFullGuard,
        expectedGeneration: runGeneration,
        fenceToken: convFenceToken,
        capabilities: effectiveCapabilities,
        now: nowIso,
        persist: false,
      });
      if (shouldStop()) {
        return hadError;
      }

      let conv: MailConversation | null = res.conversation;
      let effectiveIncludeTrash = includeTrash;
      if (res.notFound) {
        if (opts?.fallbackToIncludeTrashOnNotFound && !includeTrash && res.trashConversation) {
          conv = res.trashConversation;
          effectiveIncludeTrash = true;
        } else {
          return false;
        }
      }
      if (
        res.fromCache ||
        !conv ||
        (!res.notFound && res.status !== undefined && res.status >= 400)
      ) {
        return true;
      }

      const convMessages = conv.messages ?? [];
      const normalMessages = effectiveIncludeTrash
        ? convMessages.filter((m) => !isTrashOrSpamRole(folderRoleById.get(m.folder_id)))
        : convMessages;
      const isMixedNormalAndTrash = effectiveIncludeTrash && normalMessages.length > 0;

      // Authoritative full conversation replaces folder links so archived, moved,
      // or trashed threads immediately drop stale Inbox folder memberships.
      const convFolderIds = Array.from(
        new Set(
          convMessages
            .map((m) => m.folder_id)
            .filter((fid): fid is string => Boolean(fid && fid.trim())),
        ),
      );
      const effectiveSkipEmptyViews =
        Boolean(opts?.skipAuthoritativeEmptyViews) ||
        (convFolderIds.length > 0 &&
          convFolderIds.every((fid) => isSkipEmptyViewRole(folderRoleById.get(fid))));

      // For a mixed normal + Trash/Spam thread fetched with `includeTrash: true`,
      // never overwrite `mail_cached_conversations.detail_json` with trashed/spam
      // messages: preserve existing normal detail (if already hydrated) or persist
      // strictly the non-Trash/Spam messages, while still hydrating trashed message
      // rows/safe HTML for offline Trash/Spam access.
      let messagesToHydrate = convMessages;
      if (isMixedNormalAndTrash && existing?.detail) {
        if (
          deps.core.fences.isIdFenced('mail', conv.id, convFenceToken) ||
          deps.core.fences.isIdFenced('mail', conv.account_id, convFenceToken)
        ) {
          return hadError;
        }
        messagesToHydrate = convMessages.filter((m) =>
          isTrashOrSpamRole(folderRoleById.get(m.folder_id)),
        );
      } else {
        const convDetailToPersist: MailConversation = isMixedNormalAndTrash
          ? { ...conv, messages: normalMessages }
          : conv;
        const detailMessagesForMeta = convDetailToPersist.messages ?? [];
        const normalFolderIds = Array.from(
          new Set(
            detailMessagesForMeta
              .map((m) => m.folder_id)
              .filter((fid): fid is string => Boolean(fid && fid.trim())),
          ),
        );

        // Derive read/flag/latestAt strictly from the fresh `conv` (never writing stale
        // page `summary` fields under the newer `convFenceToken` so concurrent live
        // read/flag updates are never undone). When `summary` was already persisted on
        // the page and carries a resurfaced `sort_at` newer than `conv`, omit `latestAt`
        // so SQLite preserves `sort_at` ordering without clobbering newer timestamps.
        const newestConvTs = findNewestConversationTimestamp(detailMessagesForMeta);
        const summarySortMs = parseMailTimestampMs(summary?.sort_at);
        const shouldOmitLatestAtForResurfacedSort =
          summary !== null && summarySortMs > newestConvTs.ms;
        const effectiveLatestAt = shouldOmitLatestAtForResurfacedSort
          ? undefined
          : newestConvTs.iso || undefined;
        const effectiveLatestAtMs = shouldOmitLatestAtForResurfacedSort
          ? undefined
          : newestConvTs.ms > 0
            ? newestConvTs.ms
            : undefined;

        const convViewIds = Array.isArray(conv.views)
          ? conv.views
          : hasMailViewSummaries && !effectiveSkipEmptyViews
            ? []
            : undefined;

        const convWrite = await deps.sqlite.upsertConversations(
          [
            {
              threadId: conv.id,
              accountId: conv.account_id,
              primaryFolderId: normalFolderIds[0] ?? convFolderIds[0] ?? '',
              folderIds: convFolderIds,
              mergeFolderIds: isMixedNormalAndTrash,
              ...(convViewIds !== undefined ? { viewIds: convViewIds, mergeViewIds: false } : {}),
              subject: conv.subject || '',
              ...(effectiveLatestAt !== undefined ? { latestAt: effectiveLatestAt } : {}),
              ...(effectiveLatestAtMs !== undefined ? { latestAtMs: effectiveLatestAtMs } : {}),
              isRead:
                detailMessagesForMeta.length > 0
                  ? detailMessagesForMeta.every((m) => m.is_read)
                  : undefined,
              isFlagged:
                detailMessagesForMeta.length > 0
                  ? detailMessagesForMeta.some((m) => m.is_flagged)
                  : undefined,
              detail: convDetailToPersist,
            },
          ],
          {
            priority: 'background',
            expectedGeneration: runGeneration,
            signal,
            diskFullGuard,
            writeToken: convFenceToken,
            now: nowIso,
          },
        );
        conversationsCached += convWrite.writtenCount;
        if (!convWrite.ok || shouldStop()) {
          return hadError;
        }

        // Skip message hydration if the conversation itself was fenced or stale.
        if (convWrite.skippedFencedCount > 0 || convWrite.skippedStaleCount > 0) {
          return hadError;
        }
      }

      const inWindowMessages = messagesToHydrate.filter((msg) => {
        if (accountCutoffMs === null) {
          return true;
        }
        const msgMs = parseMailTimestampMs(msg.received_at);
        return msgMs === 0 || msgMs >= accountCutoffMs;
      });

      if (inWindowMessages.length > 0 && !shouldStop()) {
        const msgInputs: MailCachedMessageInput[] = inWindowMessages.map((msg) => {
          const msgSkipEmpty =
            effectiveSkipEmptyViews || isSkipEmptyViewRole(folderRoleById.get(msg.folder_id));
          const msgViewIds = Array.isArray(msg.views)
            ? msg.views
            : hasMailViewSummaries && !msgSkipEmpty
              ? []
              : undefined;
          return {
            messageId: msg.id,
            threadId: msg.thread_id || conv.id,
            accountId: msg.account_id || conv.account_id,
            folderId: msg.folder_id,
            dateIso: msg.received_at,
            dateMs: parseMailTimestampMs(msg.received_at),
            isRead: msg.is_read,
            isFlagged: msg.is_flagged,
            ...(msgViewIds !== undefined ? { viewIds: msgViewIds, mergeViewIds: false } : {}),
            summary: msg,
          };
        });
        const msgWrite = await deps.sqlite.upsertMessages(msgInputs, {
          priority: 'background',
          expectedGeneration: runGeneration,
          signal,
          diskFullGuard,
          writeToken: convFenceToken,
          now: nowIso,
        });
        messagesCached += msgWrite.writtenCount;
        if (!msgWrite.ok || shouldStop()) {
          return hadError;
        }

        for (const msg of inWindowMessages) {
          if (shouldStop()) {
            return hadError;
          }
          const msgSkipEmpty =
            effectiveSkipEmptyViews || isSkipEmptyViewRole(folderRoleById.get(msg.folder_id));
          const msgOutcome = await hydrateMessageDetailAndHtml(
            msg.id,
            {
              threadId: msg.thread_id || conv.id,
              accountId: msg.account_id || conv.account_id,
              folderId: msg.folder_id,
              dateIso: msg.received_at,
              etag: msg.etag,
              hasHtml: msg.has_html,
              isRead: msg.is_read,
              isFlagged: msg.is_flagged,
              respectShortLimit,
              skipAuthoritativeEmptyViews: msgSkipEmpty,
            },
            accountCutoffMs,
          );
          if (msgOutcome.hadError) {
            hadError = true;
          }
        }
      }

      if (!hadError) {
        markThreadHydrated(threadId, effectiveIncludeTrash, respectShortLimit);
      }
    } catch (error) {
      if (isDiskFullError(error) || shouldStop()) {
        return hadError;
      }
      deps.onBackgroundError?.(error);
      hadError = true;
    }

    return hadError;
  };

  try {
    if (shouldStop()) {
      return makeResult();
    }

    // Resolve grouping & hidden Mail Views preferences from ctx.getPreferences()
    // (with explicit option overrides) so cold headless wakes work identically
    // without QueryClient.
    const { isGrouped: resolvedGrouping, hiddenMailViews: resolvedHiddenMailViews } =
      await resolveMailPreferences(deps, options, signal);
    if (shouldStop()) {
      return makeResult();
    }

    const cleanTargetThreadIds = dedupeMailIds(options?.targetThreadIds);
    const cleanTargetMessageIds = dedupeMailIds(options?.targetMessageIds);
    const isTargetedDeltaRefresh =
      cleanTargetThreadIds.length > 0 || cleanTargetMessageIds.length > 0;

    // -------------------------------------------------------------------------
    // Step 1: Metadata & counts (both 'short' and 'full' budgets)
    // -------------------------------------------------------------------------
    let accounts: readonly MailAccountResource[] = [];
    let folders: readonly MailFolderResource[] = [];
    let mailViews: readonly MailViewResource[] = [];

    try {
      const accountsFenceToken = deps.core.fences.captureFetchToken();
      const accountsRes = await deps.fetches.fetchAccounts({
        client: clientMode,
        priority: 'background',
        signal,
        diskFullGuard,
        expectedGeneration: runGeneration,
        fenceToken: accountsFenceToken,
        now: nowIso,
      });
      if (accountsRes.cacheWrite.skipReason === 'disk_full' || isDiskFull()) {
        return makeResult({ stoppedOnDiskFull: true });
      }
      if (accountsRes.cacheWrite.skipReason === 'stale_generation' || isStaleGeneration()) {
        return makeResult({ staleGeneration: true });
      }
      if (shouldStop()) {
        return makeResult();
      }
      if (accountsRes.fromCache) {
        failedSteps.push('mail:accounts');
      } else {
        accounts = accountsRes.data;
        const stepOutcome = await emitStep({
          kind: 'accounts',
          items: accounts,
          latestSeq: accountsRes.latestSeq,
        });
        if (stepOutcome !== 'ok') {
          return makeResult({ stoppedOnDiskFull: stepOutcome === 'disk_full' || isDiskFull() });
        }
      }
    } catch (error) {
      if (isDiskFullError(error) || isDiskFull()) {
        return makeResult({ stoppedOnDiskFull: true });
      }
      if (shouldStop()) {
        return makeResult();
      }
      failedSteps.push('mail:accounts');
    }

    if (shouldStop()) {
      return makeResult();
    }

    try {
      const foldersFenceToken = deps.core.fences.captureFetchToken();
      const foldersRes = await deps.fetches.fetchFolders({
        client: clientMode,
        priority: 'background',
        signal,
        diskFullGuard,
        expectedGeneration: runGeneration,
        fenceToken: foldersFenceToken,
        now: nowIso,
      });
      if (foldersRes.cacheWrite.skipReason === 'disk_full' || isDiskFull()) {
        return makeResult({ stoppedOnDiskFull: true });
      }
      if (foldersRes.cacheWrite.skipReason === 'stale_generation' || isStaleGeneration()) {
        return makeResult({ staleGeneration: true });
      }
      if (shouldStop()) {
        return makeResult();
      }
      if (foldersRes.fromCache) {
        failedSteps.push('mail:folders');
      } else {
        folders = foldersRes.data;
        for (const folder of folders) {
          folderRoleById.set(folder.id, (folder.role ?? '').trim().toLowerCase());
        }
        const stepOutcome = await emitStep({
          kind: 'folders',
          items: folders,
          latestSeq: foldersRes.latestSeq,
        });
        if (stepOutcome !== 'ok') {
          return makeResult({ stoppedOnDiskFull: stepOutcome === 'disk_full' || isDiskFull() });
        }
      }
    } catch (error) {
      if (isDiskFullError(error) || isDiskFull()) {
        return makeResult({ stoppedOnDiskFull: true });
      }
      if (shouldStop()) {
        return makeResult();
      }
      failedSteps.push('mail:folders');
    }

    if (shouldStop()) {
      return makeResult();
    }

    // Best-effort parallel refresh of Mail Views, counts, VIPs (plus Follow-ups,
    // Drafts View, Scheduled, and Outbox on non-targeted runs).
    const runBestEffortMetadata = async <T>(
      fetcher: (fenceToken: FenceToken) => Promise<{
        readonly data: T;
        readonly latestSeq: string | null;
        readonly fromCache: boolean;
        readonly cacheWrite: { readonly skipReason?: string };
      }>,
      onLive: (data: T, latestSeq: string | null) => Promise<void>,
    ): Promise<void> => {
      if (shouldStop()) {
        return;
      }
      const fenceToken = deps.core.fences.captureFetchToken();
      try {
        const res = await fetcher(fenceToken);
        if (
          shouldStop() ||
          res.cacheWrite.skipReason === 'disk_full' ||
          res.cacheWrite.skipReason === 'stale_generation' ||
          res.fromCache
        ) {
          return;
        }
        await onLive(res.data, res.latestSeq);
      } catch {
        // Best-effort metadata: disk-full is already recorded on `diskFullGuard` if tripped;
        // other transient errors never block Inbox/views/folder backfill.
      }
    };

    const metadataBaseOpts = (fenceToken: FenceToken) => ({
      client: clientMode,
      priority: 'background' as const,
      signal,
      diskFullGuard,
      expectedGeneration: runGeneration,
      fenceToken,
      now: nowIso,
    });

    await Promise.all([
      runBestEffortMetadata(
        (token) => deps.fetches.fetchViews(metadataBaseOpts(token)),
        async (items, latestSeq) => {
          mailViews = items;
          await emitStep({ kind: 'views', items, latestSeq });
        },
      ),
      runBestEffortMetadata(
        (token) => deps.fetches.fetchFollowUpCounts(metadataBaseOpts(token)),
        async (counts, latestSeq) => {
          await emitStep({ kind: 'follow_up_counts', counts, latestSeq });
        },
      ),
      runBestEffortMetadata(
        (token) => deps.fetches.fetchSnoozeCounts(metadataBaseOpts(token)),
        async (counts, latestSeq) => {
          await emitStep({ kind: 'snooze_counts', counts, latestSeq });
        },
      ),
      runBestEffortMetadata(
        (token) => deps.fetches.fetchVips(metadataBaseOpts(token)),
        async (vips, latestSeq) => {
          await emitStep({ kind: 'vips', vips, latestSeq });
        },
      ),
      ...(isTargetedDeltaRefresh
        ? []
        : [
            runBestEffortMetadata(
              (token) => deps.fetches.fetchFollowUps(metadataBaseOpts(token)),
              async (followUps, latestSeq) => {
                await emitStep({ kind: 'follow_ups', followUps, latestSeq });
              },
            ),
            runBestEffortMetadata(
              (token) => deps.fetches.fetchDraftsView(metadataBaseOpts(token)),
              async (page, latestSeq) => {
                await emitStep({ kind: 'drafts_view', page, latestSeq });
              },
            ),
            runBestEffortMetadata(
              (token) => deps.fetches.fetchScheduled(metadataBaseOpts(token)),
              async (page, latestSeq) => {
                await emitStep({ kind: 'scheduled', page, latestSeq });
              },
            ),
            runBestEffortMetadata(
              (token) => deps.fetches.fetchOutbox(metadataBaseOpts(token)),
              async (items, latestSeq) => {
                await emitStep({ kind: 'outbox', items, latestSeq });
              },
            ),
          ]),
    ]);

    if (shouldStop()) {
      return makeResult();
    }

    const cutoffByAccountId = new Map<string, number>();
    const windowDaysByAccountId = new Map<string, number>();
    for (const account of accounts) {
      windowDaysByAccountId.set(
        account.id,
        resolveMobileMailPrefetchWindowDays(account.local_copy_window),
      );
      cutoffByAccountId.set(
        account.id,
        resolveMobileMailPrefetchCutoffMs(account.local_copy_window, nowMs),
      );
    }

    // -------------------------------------------------------------------------
    // Step 2: Launch Inbox (`unified:all_inboxes`) page 1
    // -------------------------------------------------------------------------
    const targetInboxList =
      options?.inboxTargets && options.inboxTargets.length > 0
        ? dedupeInboxTargets(options.inboxTargets)
        : [{ grouping: resolvedGrouping, sort: 'default' as MailListSort }];

    for (const target of targetInboxList) {
      if (shouldStop()) {
        return makeResult();
      }
      const inboxFenceToken = deps.core.fences.captureFetchToken();
      try {
        const res = await deps.fetches.fetchListPage({
          selection: { kind: 'unified', id: 'all_inboxes' },
          grouping: target.grouping,
          sort: target.sort,
          limit: MAIL_PREFETCH_PAGE_SIZE,
          accounts,
          folders,
          client: clientMode,
          priority: 'background',
          signal,
          diskFullGuard,
          expectedGeneration: runGeneration,
          fenceToken: inboxFenceToken,
          capabilities: effectiveCapabilities,
          now: nowIso,
          // Leave SQLite bulk/FTS persistence to Step 4/5 so per-account Local-Copy
          // Window cutoffs and pre-upsert conversation comparison remain exact.
          persist: false,
        });
        if (shouldStop()) {
          return makeResult();
        }
        if (res.fromCache) {
          failedSteps.push('mail:all_inboxes');
        } else {
          const stepOutcome = await emitStep({
            kind: 'inbox_page',
            grouping: target.grouping,
            sort: target.sort,
            page: res.page,
            latestSeq: res.latestSeq,
          });
          if (stepOutcome !== 'ok') {
            return makeResult({ stoppedOnDiskFull: stepOutcome === 'disk_full' || isDiskFull() });
          }
        }
      } catch (error) {
        if (isDiskFullError(error) || isDiskFull()) {
          return makeResult({ stoppedOnDiskFull: true });
        }
        if (shouldStop()) {
          return makeResult();
        }
        failedSteps.push('mail:all_inboxes');
      }
    }

    if (shouldStop()) {
      return makeResult();
    }

    // -------------------------------------------------------------------------
    // Step 3: Visible Mail Views page 1 (skip full fan-out on targeted delta runs)
    // -------------------------------------------------------------------------
    const visibleMailViews = isTargetedDeltaRefresh
      ? []
      : orderMailViews(mailViews, resolvedHiddenMailViews);

    for (const view of visibleMailViews) {
      if (shouldStop()) {
        return makeResult();
      }
      const viewFenceToken = deps.core.fences.captureFetchToken();
      try {
        const res = await deps.fetches.fetchListPage({
          selection: { kind: 'mail_view', id: view.id },
          grouping: resolvedGrouping,
          sort: 'default',
          limit: MAIL_PREFETCH_PAGE_SIZE,
          accounts,
          folders,
          client: clientMode,
          priority: 'background',
          signal,
          diskFullGuard,
          expectedGeneration: runGeneration,
          fenceToken: viewFenceToken,
          capabilities: effectiveCapabilities,
          now: nowIso,
          persist: true,
        });
        if (!res.fromCache) {
          if (resolvedGrouping) {
            conversationsCached += res.cacheWrite.writtenCount;
          } else {
            messagesCached += res.cacheWrite.writtenCount;
          }
        }
        if (res.cacheWrite.skipReason === 'disk_full' || isDiskFull()) {
          return makeResult({ stoppedOnDiskFull: true });
        }
        if (res.cacheWrite.skipReason === 'stale_generation' || isStaleGeneration()) {
          return makeResult({ staleGeneration: true });
        }
        if (shouldStop()) {
          return makeResult();
        }
        if (res.fromCache || res.cacheWrite.status === 'failed') {
          failedSteps.push(`mail:view:${view.id}`);
          continue;
        }
        mailViewsPrefetched += 1;

        const stepOutcome = await emitStep({
          kind: 'mail_view_page',
          viewId: view.id,
          grouping: resolvedGrouping,
          sort: 'default',
          page: res.page,
          latestSeq: res.latestSeq,
        });
        if (stepOutcome !== 'ok') {
          return makeResult({ stoppedOnDiskFull: stepOutcome === 'disk_full' || isDiskFull() });
        }
      } catch (error) {
        if (isDiskFullError(error) || isDiskFull()) {
          return makeResult({ stoppedOnDiskFull: true });
        }
        if (shouldStop()) {
          return makeResult();
        }
        if (error instanceof MailRequestError && error.status === 404) {
          // 404 view links were already cleared by `fetchListPage`; continue cleanly.
          continue;
        }
        failedSteps.push(`mail:view:${view.id}`);
      }
    }

    if (shouldStop()) {
      return makeResult();
    }

    // -------------------------------------------------------------------------
    // Step 4a: Targeted delta refresh (specific changed message/thread IDs)
    // -------------------------------------------------------------------------
    const threadsToForceRefresh = new Set<string>(cleanTargetThreadIds);
    for (const messageId of cleanTargetMessageIds) {
      if (shouldStop()) {
        return makeResult();
      }
      const msgOutcome = await hydrateMessageDetailAndHtml(
        messageId,
        { forceRefresh: true, respectShortLimit: false },
        null,
      );
      if (msgOutcome.threadId) {
        threadsToForceRefresh.add(msgOutcome.threadId);
      }
    }
    for (const threadId of threadsToForceRefresh) {
      if (shouldStop()) {
        return makeResult();
      }
      await hydrateConversationDetail(threadId, null, null, {
        forceRefresh: true,
        respectShortLimit: false,
        includeTrash: false,
        fallbackToIncludeTrashOnNotFound: true,
      });
    }

    if (shouldStop() || accounts.length === 0) {
      return makeResult();
    }

    // -------------------------------------------------------------------------
    // Step 4b: `full`-only per-account retention pruning + cross-account
    // orphaned legacy `mail:html:*` sweep via `cache_values.updated_at`
    // -------------------------------------------------------------------------
    if (budget === 'full') {
      // Compute the minimum (oldest / longest-window) cutoff across ALL accounts so
      // a shorter-window account (e.g. 30d) never sweeps another account's (e.g. 365d)
      // unindexed legacy `mail:html:*` entry.
      let minAccountCutoffMs = Number.POSITIVE_INFINITY;
      for (const account of accounts) {
        const cutoffMs = cutoffByAccountId.get(account.id)!;
        if (cutoffMs < minAccountCutoffMs) {
          minAccountCutoffMs = cutoffMs;
        }
      }

      for (let idx = 0; idx < accounts.length; idx += 1) {
        if (shouldStop()) {
          return makeResult();
        }
        const account = accounts[idx]!;
        const cutoffMs = cutoffByAccountId.get(account.id)!;
        const isLastAccount = idx === accounts.length - 1;
        try {
          const pruneRes =
            isLastAccount && Number.isFinite(minAccountCutoffMs)
              ? await deps.sqlite.pruneBefore(account.id, cutoffMs, {
                  priority: 'background',
                  expectedGeneration: runGeneration,
                  signal,
                  diskFullGuard,
                  sweepOrphanLegacyHtml: true,
                  sweepOrphanLegacyHtmlCutoffMs: minAccountCutoffMs,
                })
              : await deps.sqlite.pruneBefore(account.id, cutoffMs, {
                  priority: 'background',
                  expectedGeneration: runGeneration,
                  signal,
                  diskFullGuard,
                });
          if (!pruneRes.ok || shouldStop()) {
            return makeResult({
              stoppedOnDiskFull: pruneRes.stoppedReason === 'disk_full' || isDiskFull(),
              staleGeneration: pruneRes.stoppedReason === 'stale_generation' || isStaleGeneration(),
            });
          }
          prunedConversations += pruneRes.deletedConversations;
          prunedMessages += pruneRes.deletedMessages;
          sweptOrphanLegacyHtmlKeys += pruneRes.sweptOrphanLegacyHtmlKeys;
        } catch (error) {
          if (isDiskFullError(error) || isDiskFull()) {
            return makeResult({ stoppedOnDiskFull: true });
          }
          if (shouldStop()) {
            return makeResult();
          }
          deps.onBackgroundError?.(error);
          failedSteps.push(`mail:prune:${account.id}`);
        }
      }
    }

    // -------------------------------------------------------------------------
    // Step 5: Fair multi-account Inbox-first folder backfill
    // -------------------------------------------------------------------------
    const foldersByAccount = new Map<string, MailFolderResource[]>();
    for (const folder of folders) {
      const list = foldersByAccount.get(folder.account_id) ?? [];
      list.push(folder);
      foldersByAccount.set(folder.account_id, list);
    }

    const inboxEntries: FolderScanEntry[] = [];
    const otherFolderEntries: FolderScanEntry[] = [];
    for (const account of accounts) {
      accountsProcessed += 1;
      const windowDays =
        windowDaysByAccountId.get(account.id) ?? DEFAULT_MOBILE_MAIL_LOCAL_COPY_WINDOW_DAYS;
      const cutoffMs =
        cutoffByAccountId.get(account.id) ??
        resolveMobileMailPrefetchCutoffMs(account.local_copy_window, nowMs);
      const accountFolders = sortFoldersForBackfill(foldersByAccount.get(account.id) ?? []);
      for (const folder of accountFolders) {
        const entry: FolderScanEntry = { account, folder, windowDays, cutoffMs };
        if ((folder.role ?? '').trim().toLowerCase() === 'inbox') {
          inboxEntries.push(entry);
        } else if (budget === 'full') {
          otherFolderEntries.push(entry);
        }
      }
    }

    const orderedEntries: FolderScanEntry[] =
      budget === 'short' ? inboxEntries : [...inboxEntries, ...otherFolderEntries];

    // On multi-account 'short' bursts, collect Inbox page-1 hydration candidates
    // per Inbox and hydrate them round-robin so Account 1 cannot starve Account 2
    // of the 15-conversation / 25-message short caps.
    const shortHydrationQueues: PendingShortHydrationItem[][] = [];

    for (const { account, folder, windowDays, cutoffMs } of orderedEntries) {
      if (shouldStop()) {
        return makeResult();
      }
      foldersScanned += 1;

      const folderRoleLower = (folder.role ?? '').trim().toLowerCase();
      const skipAuthoritativeEmptyViews = isSkipEmptyViewRole(folderRoleLower);
      const isTrashOrSpam = folderRoleLower === 'trash' || folderRoleLower === 'spam';

      const priorState = budget === 'full' ? await readFolderState(folder.id) : null;
      if (shouldStop()) {
        return makeResult();
      }
      const windowExpanded =
        priorState?.completedWindowDays !== null &&
        priorState?.completedWindowDays !== undefined &&
        windowDays > priorState.completedWindowDays;
      const alreadyBackfilledForWindow =
        budget === 'full' &&
        !windowExpanded &&
        priorState?.completedWindowDays !== null &&
        priorState?.completedWindowDays !== undefined &&
        priorState.completedWindowDays >= windowDays &&
        !priorState.resumeCursor &&
        !priorState.headIncomplete;
      const effectivePriorCompletedWindowDays = windowExpanded
        ? null
        : (priorState?.completedWindowDays ?? null);

      const scanPagesFromCursor = async (
        initialCursor: string | undefined,
        maxPages: number | null,
        stopOnKnownCachedPage: boolean,
        persistCursor: boolean,
        reconcileHeadRange: boolean,
        stopAtCursor?: string | null,
        deferShortHydrationToQueue?: PendingShortHydrationItem[],
        markHeadIncompleteOnContinue?: {
          readonly resumeCursor: string;
          readonly completedWindowDays: number | null;
        },
      ): Promise<{
        readonly reachedEnd: boolean;
        readonly reachedFolderEnd: boolean;
        readonly nextCursor: string | null;
        readonly hadErrors: boolean;
        readonly cursorRejected: boolean;
      }> => {
        let cursor: string | undefined = initialCursor;
        let pagesRead = 0;
        let hadErrors = false;
        let firstErrorCursor: string | null = null;
        let markedHeadIncomplete = false;
        const observedThreadIds: string[] = [];
        let minScannedNonPinnedLatestMs: number | null = null;
        let reachedEnd = false;
        let reachedFolderEnd = false;
        let firstPageFenceToken: FenceToken | null = null;

        const recordPageError = (pageCursor: string | null): void => {
          if (!hadErrors) {
            firstErrorCursor = pageCursor;
          }
          hadErrors = true;
        };

        while (!shouldStop()) {
          if (maxPages !== null && pagesRead >= maxPages) {
            break;
          }

          const pageCursor = cursor ?? null;
          // Capture a fresh fenceToken strictly before EVERY page GET so a long
          // backfill never uses a single stale token across pages.
          const pageFenceToken = deps.core.fences.captureFetchToken();
          if (firstPageFenceToken === null) {
            firstPageFenceToken = pageFenceToken;
          }

          let res;
          try {
            res = await folderApiClient.GET('/api/v1/mail/conversations', {
              params: {
                query: {
                  folder_id: folder.id,
                  ...(cursor ? { cursor } : {}),
                  limit: MAIL_PREFETCH_PAGE_SIZE,
                },
              },
              signal,
            });
          } catch (error) {
            if (isDiskFullError(error) || shouldStop()) {
              return {
                reachedEnd: false,
                reachedFolderEnd: false,
                nextCursor: hadErrors ? firstErrorCursor : pageCursor,
                hadErrors: true,
                cursorRejected: false,
              };
            }
            recordPageError(pageCursor);
            failedSteps.push(`mail:folder:${folder.id}`);
            return {
              reachedEnd: false,
              reachedFolderEnd: false,
              nextCursor: firstErrorCursor,
              hadErrors: true,
              cursorRejected: false,
            };
          }

          if (shouldStop()) {
            return {
              reachedEnd: false,
              reachedFolderEnd: false,
              nextCursor: hadErrors ? firstErrorCursor : pageCursor,
              hadErrors,
              cursorRejected: false,
            };
          }

          if (!res.response.ok || !res.data) {
            if (
              initialCursor &&
              pagesRead === 0 &&
              (res.response.status === 400 || res.response.status === 422)
            ) {
              return {
                reachedEnd: false,
                reachedFolderEnd: false,
                nextCursor: null,
                hadErrors: true,
                cursorRejected: true,
              };
            }
            recordPageError(pageCursor);
            failedSteps.push(`mail:folder:${folder.id}`);
            return {
              reachedEnd: false,
              reachedFolderEnd: false,
              nextCursor: firstErrorCursor,
              hadErrors: true,
              cursorRejected: false,
            };
          }

          pagesRead += 1;
          const items = res.data.items ?? [];
          const inWindowItems: MailConversationSummary[] = [];
          let sawNonPinnedOlderThanCutoff = false;

          for (const item of items) {
            observedThreadIds.push(item.id);
            const latestMs = parseMailTimestampMs(item.latest_at);
            // Server lists are ordered by `sort_at` (which reflects snooze resurfacing or
            // linked drafts). Use `sort_at` for the pagination stop check so an old
            // resurfaced thread near page 1 never prematurely halts backfill of newer mail.
            const sortMs = parseMailTimestampMs(item.sort_at || item.latest_at);
            const effectiveMs = Math.max(latestMs, sortMs);
            if (!item.is_pinned && effectiveMs > 0) {
              minScannedNonPinnedLatestMs =
                minScannedNonPinnedLatestMs === null
                  ? effectiveMs
                  : Math.min(minScannedNonPinnedLatestMs, effectiveMs);
            }

            if (sortMs > 0 && sortMs < cutoffMs && !item.is_pinned) {
              sawNonPinnedOlderThanCutoff = true;
            }

            if (effectiveMs > 0 && effectiveMs < cutoffMs) {
              continue;
            }
            inWindowItems.push(item);
          }

          if (inWindowItems.length > 0) {
            // Snapshot existing cached rows BEFORE upserting summaries so new replies or
            // flag changes on already-cached threads are detected against prior `detail`.
            const existingByThreadId = new Map<
              string,
              MailCachedConversationRecord<MailConversationSummary, MailConversation> | null
            >();
            let allNonPinnedAlreadyUpToDate = stopOnKnownCachedPage;
            for (const item of inWindowItems) {
              if (shouldStop()) {
                return {
                  reachedEnd: false,
                  reachedFolderEnd: false,
                  nextCursor: hadErrors ? firstErrorCursor : pageCursor,
                  hadErrors,
                  cursorRejected: false,
                };
              }
              const existing = await deps.reader
                .readCachedConversation<MailConversationSummary, MailConversation>(item.id)
                .catch(() => null);
              existingByThreadId.set(item.id, existing);
              if (!item.is_pinned && !isConversationCacheUpToDate(existing, item)) {
                allNonPinnedAlreadyUpToDate = false;
              }
            }

            const cacheInputs = inWindowItems.map((conv): MailCachedConversationInput => {
              const existing = existingByThreadId.get(conv.id) ?? null;
              if (isTrashOrSpam && hasNormalFolderLink(existing)) {
                return {
                  threadId: conv.id,
                  accountId: conv.account_id,
                  folderIds: [folder.id],
                  mergeFolderIds: true,
                };
              }
              return conversationToCacheInput(conv, folder.id, true, {
                hasMailViewSummaries,
                skipAuthoritativeEmptyViews,
              });
            });
            try {
              const writeRes = await deps.sqlite.upsertConversations(cacheInputs, {
                priority: 'background',
                expectedGeneration: runGeneration,
                signal,
                diskFullGuard,
                writeToken: pageFenceToken,
                now: nowIso,
              });
              conversationsCached += writeRes.writtenCount;
              if (!writeRes.ok || shouldStop()) {
                return {
                  reachedEnd: false,
                  reachedFolderEnd: false,
                  nextCursor: hadErrors ? firstErrorCursor : pageCursor,
                  hadErrors,
                  cursorRejected: false,
                };
              }
            } catch (error) {
              if (isDiskFullError(error) || shouldStop()) {
                return {
                  reachedEnd: false,
                  reachedFolderEnd: false,
                  nextCursor: hadErrors ? firstErrorCursor : pageCursor,
                  hadErrors: true,
                  cursorRejected: false,
                };
              }
              deps.onBackgroundError?.(error);
              recordPageError(pageCursor);
              failedSteps.push(`mail:folder:${folder.id}`);
              return {
                reachedEnd: false,
                reachedFolderEnd: false,
                nextCursor: firstErrorCursor,
                hadErrors: true,
                cursorRejected: false,
              };
            }

            try {
              const searchRes = await deps.searchIndexer.upsertSearchFromConversations(
                inWindowItems,
                {
                  folderId: folder.id,
                  priority: 'background',
                  expectedGeneration: runGeneration,
                  signal,
                  diskFullGuard,
                  writeToken: pageFenceToken,
                  now: nowIso,
                },
              );
              if (!searchRes.ok || shouldStop()) {
                return {
                  reachedEnd: false,
                  reachedFolderEnd: false,
                  nextCursor: hadErrors ? firstErrorCursor : pageCursor,
                  hadErrors,
                  cursorRejected: false,
                };
              }
            } catch (error) {
              if (isDiskFullError(error) || shouldStop()) {
                return {
                  reachedEnd: false,
                  reachedFolderEnd: false,
                  nextCursor: hadErrors ? firstErrorCursor : pageCursor,
                  hadErrors: true,
                  cursorRejected: false,
                };
              }
              deps.onBackgroundError?.(error);
              recordPageError(pageCursor);
              failedSteps.push(`mail:folder:${folder.id}`);
              return {
                reachedEnd: false,
                reachedFolderEnd: false,
                nextCursor: firstErrorCursor,
                hadErrors: true,
                cursorRejected: false,
              };
            }

            for (const item of inWindowItems) {
              if (shouldStop()) {
                return {
                  reachedEnd: false,
                  reachedFolderEnd: false,
                  nextCursor: hadErrors ? firstErrorCursor : pageCursor,
                  hadErrors,
                  cursorRejected: false,
                };
              }
              if (
                deps.core.fences.isIdFenced('mail', item.id, pageFenceToken) ||
                deps.core.fences.isIdFenced('mail', item.account_id, pageFenceToken) ||
                deps.core.fences.isIdFenced('mail', folder.id, pageFenceToken)
              ) {
                continue;
              }
              if (deferShortHydrationToQueue) {
                deferShortHydrationToQueue.push({
                  item,
                  cutoffMs,
                  pageFenceToken,
                  folderId: folder.id,
                  existingBeforeUpsert: existingByThreadId.get(item.id) ?? null,
                  includeTrash: isTrashOrSpam,
                  skipAuthoritativeEmptyViews,
                });
                continue;
              }
              const itemHadError = await hydrateConversationDetail(item.id, item, cutoffMs, {
                existingBeforeUpsert: existingByThreadId.get(item.id) ?? null,
                includeTrash: isTrashOrSpam,
                skipAuthoritativeEmptyViews,
              });
              if (itemHadError) {
                recordPageError(pageCursor);
              }
            }

            if (
              stopOnKnownCachedPage &&
              allNonPinnedAlreadyUpToDate &&
              inWindowItems.some((item) => !item.is_pinned)
            ) {
              reachedEnd = true;
              break;
            }
          }

          const hasMore = Boolean(res.data.has_more && res.data.next_cursor);
          const nextCursor = hasMore ? (res.data.next_cursor ?? null) : null;

          if (sawNonPinnedOlderThanCutoff || !hasMore || !nextCursor) {
            reachedEnd = true;
            reachedFolderEnd = true;
            if (!hasMore) {
              minScannedNonPinnedLatestMs = null;
            }
            break;
          }

          if (stopAtCursor && nextCursor === stopAtCursor) {
            cursor = nextCursor;
            break;
          }

          cursor = nextCursor;
          // Persist headIncomplete before walking past page 1 of a head catch-up scan so
          // an OS wake abort on page 2 forces the next wake to bridge the head gap instead
          // of stopping early on the already-cached page 1.
          if (markHeadIncompleteOnContinue && !markedHeadIncomplete && budget === 'full') {
            markedHeadIncomplete = true;
            await writeFolderState(folder.id, {
              resumeCursor: markHeadIncompleteOnContinue.resumeCursor,
              completedWindowDays: markHeadIncompleteOnContinue.completedWindowDays,
              headIncomplete: true,
              updatedAt: nowIso,
            });
          }
          // Never advance the saved deep checkpoint past the first page that had an error.
          if (persistCursor && budget === 'full' && !hadErrors) {
            await writeFolderState(folder.id, {
              resumeCursor: cursor,
              completedWindowDays: effectivePriorCompletedWindowDays,
              headIncomplete: false,
              updatedAt: nowIso,
            });
          }
        }

        // Reconcile folder links across the contiguous head range scanned from page 1
        // using `firstPageFenceToken` so threads committed AFTER page 1 started are never
        // stripped, while archived/moved/trashed threads drop their stale folder link.
        if (
          reconcileHeadRange &&
          !shouldStop() &&
          !hadErrors &&
          pagesRead > 0 &&
          firstPageFenceToken !== null
        ) {
          try {
            await deps.sqlite.reconcileFolderLinks(folder.id, observedThreadIds, {
              minLatestAtMs: minScannedNonPinnedLatestMs,
              accountId: account.id,
              priority: 'background',
              expectedGeneration: runGeneration,
              signal,
              diskFullGuard,
              writeToken: firstPageFenceToken,
            });
          } catch (error) {
            if (isDiskFullError(error) || shouldStop()) {
              return {
                reachedEnd: false,
                reachedFolderEnd: false,
                nextCursor: hadErrors ? firstErrorCursor : (cursor ?? null),
                hadErrors: true,
                cursorRejected: false,
              };
            }
            deps.onBackgroundError?.(error);
            hadErrors = true;
            failedSteps.push(`mail:folder:${folder.id}`);
          }
        }

        return {
          reachedEnd,
          reachedFolderEnd,
          nextCursor: hadErrors ? firstErrorCursor : reachedEnd ? null : (cursor ?? null),
          hadErrors,
          cursorRejected: false,
        };
      };

      if (budget === 'short') {
        const folderQueue: PendingShortHydrationItem[] = [];
        await scanPagesFromCursor(undefined, 1, false, false, true, null, folderQueue);
        if (folderQueue.length > 0) {
          shortHydrationQueues.push(folderQueue);
        }
        continue;
      }

      // Full budget:
      if (priorState?.resumeCursor && !windowExpanded) {
        // 1. Catch up new head items from page 1 until reaching already-cached mail or
        //    the saved deep cursor without overwriting `resumeCursor`. If a prior wake
        //    was interrupted mid-head-catch-up (`headIncomplete === true`), disable the
        //    known-page stop until the head scan reaches `priorState.resumeCursor` or end.
        const headOutcome = await scanPagesFromCursor(
          undefined,
          null,
          !priorState.headIncomplete,
          false,
          true,
          priorState.resumeCursor,
          undefined,
          {
            resumeCursor: priorState.resumeCursor,
            completedWindowDays: priorState.completedWindowDays,
          },
        );
        if (shouldStop()) {
          return makeResult();
        }

        if (headOutcome.reachedFolderEnd) {
          if (!headOutcome.hadErrors) {
            await writeFolderState(folder.id, {
              resumeCursor: null,
              completedWindowDays: windowDays,
              headIncomplete: false,
              updatedAt: nowIso,
            });
          }
          continue;
        }

        // Clear `headIncomplete` once head catch-up completes cleanly up to `resumeCursor`.
        if (!headOutcome.hadErrors && priorState.headIncomplete) {
          await writeFolderState(folder.id, {
            resumeCursor: priorState.resumeCursor,
            completedWindowDays: priorState.completedWindowDays,
            headIncomplete: false,
            updatedAt: nowIso,
          });
          if (shouldStop()) {
            return makeResult();
          }
        }

        // 2. Continue backfilling from the saved deep cursor where the prior run left off.
        const resumeOutcome = await scanPagesFromCursor(
          priorState.resumeCursor,
          null,
          false,
          true,
          false,
        );
        if (shouldStop()) {
          return makeResult();
        }

        if (resumeOutcome.cursorRejected) {
          // Server rejected the saved cursor (400/422): clear it and perform one clean rescan.
          await writeFolderState(folder.id, {
            resumeCursor: null,
            completedWindowDays: null,
            headIncomplete: false,
            updatedAt: nowIso,
          });
          if (shouldStop()) {
            return makeResult();
          }
          const rescanOutcome = await scanPagesFromCursor(undefined, null, false, true, true);
          if (shouldStop()) {
            return makeResult();
          }
          if (rescanOutcome.reachedEnd && !rescanOutcome.hadErrors) {
            await writeFolderState(folder.id, {
              resumeCursor: null,
              completedWindowDays: windowDays,
              headIncomplete: false,
              updatedAt: nowIso,
            });
          } else if (rescanOutcome.nextCursor) {
            await writeFolderState(folder.id, {
              resumeCursor: rescanOutcome.nextCursor,
              completedWindowDays: null,
              headIncomplete: false,
              updatedAt: nowIso,
            });
          }
          continue;
        }

        const combinedErrors = headOutcome.hadErrors || resumeOutcome.hadErrors;
        if (resumeOutcome.reachedEnd && !combinedErrors) {
          await writeFolderState(folder.id, {
            resumeCursor: null,
            completedWindowDays: windowDays,
            headIncomplete: false,
            updatedAt: nowIso,
          });
        } else if (resumeOutcome.nextCursor) {
          await writeFolderState(folder.id, {
            resumeCursor: resumeOutcome.nextCursor,
            completedWindowDays: priorState.completedWindowDays,
            headIncomplete: headOutcome.hadErrors,
            updatedAt: nowIso,
          });
        }
        continue;
      }

      // Fresh, expanded-window, or steady-state incremental full scan.
      const scanOutcome = await scanPagesFromCursor(
        undefined,
        null,
        alreadyBackfilledForWindow,
        true,
        true,
      );
      if (shouldStop()) {
        return makeResult();
      }

      if (scanOutcome.reachedEnd && !scanOutcome.hadErrors) {
        await writeFolderState(folder.id, {
          resumeCursor: null,
          completedWindowDays: windowDays,
          headIncomplete: false,
          updatedAt: nowIso,
        });
      } else if (scanOutcome.nextCursor) {
        await writeFolderState(folder.id, {
          resumeCursor: scanOutcome.nextCursor,
          completedWindowDays: effectivePriorCompletedWindowDays,
          headIncomplete: false,
          updatedAt: nowIso,
        });
      }
    }

    // Round-robin short-budget detail hydration across all Inbox queues so multi-account
    // users get fair hydration slots under the 15-conversation / 25-message short caps.
    if (budget === 'short' && shortHydrationQueues.length > 0 && !shouldStop()) {
      const queueIndices = shortHydrationQueues.map(() => 0);
      let remaining = true;
      while (remaining && !shouldStop()) {
        if (shortHydratedThreadsCount >= SHORT_BUDGET_NEWEST_CONVERSATION_LIMIT) {
          break;
        }
        remaining = false;
        for (let q = 0; q < shortHydrationQueues.length; q += 1) {
          if (shouldStop() || shortHydratedThreadsCount >= SHORT_BUDGET_NEWEST_CONVERSATION_LIMIT) {
            break;
          }
          const queue = shortHydrationQueues[q]!;
          const idx = queueIndices[q]!;
          if (idx >= queue.length) {
            continue;
          }
          queueIndices[q] = idx + 1;
          remaining = true;
          const pending = queue[idx]!;
          if (
            deps.core.fences.isIdFenced('mail', pending.item.id, pending.pageFenceToken) ||
            deps.core.fences.isIdFenced('mail', pending.item.account_id, pending.pageFenceToken) ||
            deps.core.fences.isIdFenced('mail', pending.folderId, pending.pageFenceToken)
          ) {
            continue;
          }
          await hydrateConversationDetail(pending.item.id, pending.item, pending.cutoffMs, {
            existingBeforeUpsert: pending.existingBeforeUpsert,
            includeTrash: pending.includeTrash,
            skipAuthoritativeEmptyViews: pending.skipAuthoritativeEmptyViews,
          });
        }
      }
    }

    return makeResult();
  } finally {
    linked.cleanup();
  }
}

/**
 * Creates bound `MailPrefetchOperations` scoped to one `(Instance, User)` Mail
 * store instance (`ADR-0036`).
 */
export function createMailPrefetchOperations(deps: MailPrefetchDeps): MailPrefetchOperations {
  return {
    prefetchBackground: (options) => prefetchMailBackground(deps, options),
  };
}
