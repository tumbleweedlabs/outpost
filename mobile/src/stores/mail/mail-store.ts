import type { OutpostApiClient } from '@outpost/api-client';

import type { CapabilitySource } from '../../auth/capabilities';
import type {
  AppPreferencesSnapshot,
  AuthenticatedHttpTransport,
  SessionTeardownCallback,
} from '../../core/runtime/app-stores';
import type { StoreCoreBundle } from '../core/index';
import {
  createLinkedAbortSignal,
  type StoreSyncReconcileDelegate,
} from '../core/reconcile-coordinator';
import type { FenceToken } from '../core/tombstone-fence';
import { createMailFetchOperations, type MailFetchOperations } from './mail-fetch';
import {
  createMailPrefetchOperations,
  type MailBackgroundPrefetchOptions,
  type MailBackgroundPrefetchResult,
} from './mail-prefetch';
import {
  createMailPushWarmOperations,
  type WarmFollowUpPushOptions,
  type WarmFollowUpPushResult,
  type WarmNewMailPushOptions,
  type WarmNewMailPushResult,
} from './mail-push-warm';
import { createMailReader, type MailReader } from './mail-reads';
import { createMailSyncReconcileDelegate } from './mail-reconcile';
import { createMailSearchIndexer, type MailSearchIndexer } from './mail-search-index';
import {
  createMailSqliteWriter,
  type MailSqliteContext,
  type MailSqliteWriter,
} from './mail-sqlite';
import {
  createMailWriteEpochTracker,
  type CreateMailWriteEpochTrackerOptions,
} from './mail-write-epoch';

export interface MailReadThroughStoreDeps {
  readonly core: StoreCoreBundle;
  /** Authenticated user ID for exact-key legacy `mail:html:<userId>:<messageId>` lifecycle. */
  readonly userId: string;
  readonly apiClient: OutpostApiClient;
  readonly backgroundApiClient: OutpostApiClient;
  /** Authenticated HTTP transport for direct Bearer safe-HTML + inline CID fetches. */
  readonly httpTransport?: AuthenticatedHttpTransport | null;
  readonly getCapabilities?: () => CapabilitySource;
  readonly getPreferences?: () => Promise<AppPreferencesSnapshot>;
  /** Registers teardown cancellation/drain for in-flight Mail loops strictly before `storage.close()`. */
  readonly registerSessionTeardown?: (fn: SessionTeardownCallback) => () => void;
  /** Optional clock override for deterministic sync reconciliation tests. */
  readonly now?: () => string;
  /** Optional observer for non-disk-full local cache write failures. */
  readonly onBackgroundError?: (error: unknown) => void;
  /** Optional bounded write-epoch tracker configuration (for deterministic testing). */
  readonly writeEpoch?: CreateMailWriteEpochTrackerOptions;
}

/**
 * Framework-free Mail read-through store (`stores.mail`) owning:
 * - Pre-dispatch tombstone fence & rebuild-generation capture
 * - All 10 `mail:cached:*` metadata readers, writers, and fetchers
 * - Instant frame-1 local SQLite readers (`readListPage`, `readConversation`,
 *   `readMessageDetail`, `readMessagesByThread`, `readSafeHtml`, and low-level
 *   cached list/record readers)
 * - Instance fetch-and-cache operations (`fetchListPage`, `fetchConversation`,
 *   `fetchMessageDetail`, ADR-0034 `fetchMessageHtml`)
 * - Local projections, exact-key ADR-0034 safe-HTML persistence, folder/view
 *   link reconciliation, retention pruning + orphan legacy HTML sweep, and
 *   entity/thread/folder/account evictions
 * - Mail FTS5 search indexing (`useFtsLane: true`, 5,000-row retention cap)
 * - Phase 1 atomic delta-sync reconciliation delegate (`reconcileSyncChanges`)
 * - 5-step background prefetch (`prefetchBackground`) and visible-push warmers
 *   (`warmNewMailPush`, `warmFollowUpPush`)
 */
export interface MailReadThroughStore
  extends MailReader,
    MailFetchOperations,
    MailSqliteWriter,
    MailSearchIndexer {
  // Token & rebuild-generation capture (strictly before dispatch)
  readonly captureFenceToken: () => FenceToken;
  readonly captureGeneration: () => number;

  // Phase 1 sync reconciliation delegate (`SyncReconcileStoreDelegates['mail']`)
  readonly reconcileSyncChanges: StoreSyncReconcileDelegate;

  // Background prefetch & visible-push warming
  readonly prefetchBackground: (
    options?: MailBackgroundPrefetchOptions,
  ) => Promise<MailBackgroundPrefetchResult>;
  readonly warmNewMailPush: (options: WarmNewMailPushOptions) => Promise<WarmNewMailPushResult>;
  readonly warmFollowUpPush: (
    options: WarmFollowUpPushOptions,
  ) => Promise<WarmFollowUpPushResult>;
}

/**
 * Creates a frozen, session-scoped `MailReadThroughStore` isolated to a single
 * `(Instance, User)` workspace bundle (`ADR-0036`).
 */
export function createMailReadThroughStore(deps: MailReadThroughStoreDeps): MailReadThroughStore {
  const writeEpoch = createMailWriteEpochTracker(deps.writeEpoch);

  // Store-owned teardown controller so `registerSessionTeardown` immediately
  // aborts and drains any active background prefetch / push-warm loops strictly
  // before `storage.close()`, even if `core.teardownSignal` was not yet aborted.
  const storeTeardownController = new AbortController();
  const activeBackgroundRuns = new Set<Promise<unknown>>();

  let removeCoreTeardownListener: (() => void) | undefined;
  const externalTeardownSignal = deps.core.teardownSignal;
  if (externalTeardownSignal) {
    if (externalTeardownSignal.aborted) {
      storeTeardownController.abort();
    } else {
      const onExternalAbort = () => {
        if (!storeTeardownController.signal.aborted) {
          storeTeardownController.abort();
        }
      };
      externalTeardownSignal.addEventListener('abort', onExternalAbort, { once: true });
      removeCoreTeardownListener = () =>
        externalTeardownSignal.removeEventListener('abort', onExternalAbort);
    }
  }

  const effectiveCore: StoreCoreBundle = {
    ...deps.core,
    teardownSignal: storeTeardownController.signal,
  };

  if (deps.registerSessionTeardown) {
    deps.registerSessionTeardown(async () => {
      if (removeCoreTeardownListener) {
        removeCoreTeardownListener();
        removeCoreTeardownListener = undefined;
      }
      if (!storeTeardownController.signal.aborted) {
        storeTeardownController.abort();
      }
      while (activeBackgroundRuns.size > 0) {
        await Promise.allSettled(Array.from(activeBackgroundRuns));
      }
    });
  }

  const sqliteCtx: MailSqliteContext = {
    core: effectiveCore,
    userId: deps.userId,
    writeEpoch,
  };

  const sqlite = createMailSqliteWriter(sqliteCtx);
  const reader = createMailReader(sqliteCtx);
  const searchIndexer = createMailSearchIndexer(sqliteCtx);
  const fetches = createMailFetchOperations({
    core: effectiveCore,
    userId: deps.userId,
    writeEpoch,
    apiClient: deps.apiClient,
    backgroundApiClient: deps.backgroundApiClient,
    ...(deps.httpTransport !== undefined ? { httpTransport: deps.httpTransport } : {}),
    ...(deps.getCapabilities ? { getCapabilities: deps.getCapabilities } : {}),
    ...(deps.onBackgroundError ? { onBackgroundError: deps.onBackgroundError } : {}),
  });
  const reconcileSyncChanges = createMailSyncReconcileDelegate({
    userId: deps.userId,
    writeEpoch,
    ...(deps.now ? { now: deps.now } : {}),
  });
  const prefetch = createMailPrefetchOperations({
    core: effectiveCore,
    userId: deps.userId,
    writeEpoch,
    apiClient: deps.apiClient,
    backgroundApiClient: deps.backgroundApiClient,
    fetches,
    reader,
    sqlite,
    searchIndexer,
    ...(deps.getCapabilities ? { getCapabilities: deps.getCapabilities } : {}),
    ...(deps.getPreferences ? { getPreferences: deps.getPreferences } : {}),
    ...(deps.onBackgroundError ? { onBackgroundError: deps.onBackgroundError } : {}),
  });
  const pushWarm = createMailPushWarmOperations({
    core: effectiveCore,
    apiClient: deps.apiClient,
    backgroundApiClient: deps.backgroundApiClient,
    fetches,
    ...(deps.getCapabilities ? { getCapabilities: deps.getCapabilities } : {}),
    ...(deps.getPreferences ? { getPreferences: deps.getPreferences } : {}),
    ...(deps.onBackgroundError ? { onBackgroundError: deps.onBackgroundError } : {}),
  });

  function trackBackgroundRun<T>(
    callerSignal: AbortSignal | undefined,
    runner: (signal: AbortSignal | undefined) => Promise<T>,
  ): Promise<T> {
    const linked = createLinkedAbortSignal(callerSignal, storeTeardownController.signal);
    const runPromise = Promise.resolve()
      .then(() => runner(linked.signal))
      .finally(() => {
        linked.cleanup();
        activeBackgroundRuns.delete(runPromise);
      });
    activeBackgroundRuns.add(runPromise);
    return runPromise;
  }

  return Object.freeze({
    captureFenceToken: () => deps.core.fences.captureFetchToken(),
    captureGeneration: () => deps.core.queue.captureGeneration(),

    // 10 metadata readers & writers
    readAccounts: reader.readAccounts,
    writeAccounts: reader.writeAccounts,
    readFolders: reader.readFolders,
    writeFolders: reader.writeFolders,
    readViews: reader.readViews,
    writeViews: reader.writeViews,
    readFollowUpCounts: reader.readFollowUpCounts,
    writeFollowUpCounts: reader.writeFollowUpCounts,
    readSnoozeCounts: reader.readSnoozeCounts,
    writeSnoozeCounts: reader.writeSnoozeCounts,
    readVips: reader.readVips,
    writeVips: reader.writeVips,
    readFollowUps: reader.readFollowUps,
    writeFollowUps: reader.writeFollowUps,
    readDraftsView: reader.readDraftsView,
    writeDraftsView: reader.writeDraftsView,
    readScheduled: reader.readScheduled,
    writeScheduled: reader.writeScheduled,
    readOutbox: reader.readOutbox,
    writeOutbox: reader.writeOutbox,

    // 10 metadata fetchers
    fetchAccounts: fetches.fetchAccounts,
    fetchFolders: fetches.fetchFolders,
    fetchViews: fetches.fetchViews,
    fetchFollowUpCounts: fetches.fetchFollowUpCounts,
    fetchSnoozeCounts: fetches.fetchSnoozeCounts,
    fetchVips: fetches.fetchVips,
    fetchFollowUps: fetches.fetchFollowUps,
    fetchDraftsView: fetches.fetchDraftsView,
    fetchScheduled: fetches.fetchScheduled,
    fetchOutbox: fetches.fetchOutbox,

    // Instant frame-1 local readers
    readListPage: reader.readListPage,
    listCachedConversations: reader.listCachedConversations,
    listCachedMessages: reader.listCachedMessages,
    readCachedConversation: reader.readCachedConversation,
    readCachedMessage: reader.readCachedMessage,
    readConversation: reader.readConversation,
    readMessageDetail: reader.readMessageDetail,
    readMessagesByThread: reader.readMessagesByThread,
    readSafeHtml: reader.readSafeHtml,

    // Instance fetch-and-cache operations
    fetchListPage: fetches.fetchListPage,
    fetchConversation: fetches.fetchConversation,
    fetchMessageDetail: fetches.fetchMessageDetail,
    fetchMessageHtml: fetches.fetchMessageHtml,

    // Local projections, safe-HTML lifecycle, link reconciliation, pruning & evictions
    upsertConversations: sqlite.upsertConversations,
    upsertMessages: sqlite.upsertMessages,
    saveSafeHtml: sqlite.saveSafeHtml,
    reconcileFolderLinks: sqlite.reconcileFolderLinks,
    reconcileConversationViewLinks: sqlite.reconcileConversationViewLinks,
    reconcileMessageViewLinks: sqlite.reconcileMessageViewLinks,
    pruneBefore: sqlite.pruneBefore,
    sweepOrphanedLegacyMailHtml: sqlite.sweepOrphanedLegacyMailHtml,
    evictConversations: sqlite.evictConversations,
    evictMessages: sqlite.evictMessages,
    evictByThread: sqlite.evictByThread,
    evictByFolder: sqlite.evictByFolder,
    evictByAccount: sqlite.evictByAccount,

    // FTS5 search indexing
    upsertSearchItems: searchIndexer.upsertSearchItems,
    upsertSearchFromConversations: searchIndexer.upsertSearchFromConversations,
    upsertSearchFromMessages: searchIndexer.upsertSearchFromMessages,

    // Phase 1 sync reconciliation delegate
    reconcileSyncChanges,

    // Background prefetch & visible-push warming
    prefetchBackground: (options?: MailBackgroundPrefetchOptions) =>
      trackBackgroundRun(options?.signal, (signal) =>
        prefetch.prefetchBackground(options ? { ...options, signal } : { signal }),
      ),
    warmNewMailPush: (options: WarmNewMailPushOptions) =>
      trackBackgroundRun(options.signal, (signal) =>
        pushWarm.warmNewMailPush({ ...options, signal }),
      ),
    warmFollowUpPush: (options: WarmFollowUpPushOptions) =>
      trackBackgroundRun(options.signal, (signal) =>
        pushWarm.warmFollowUpPush({ ...options, signal }),
      ),
  });
}
