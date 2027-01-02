import { isAPIError, type OutpostApiClient } from '@outpost/api-client';

import type { CapabilitySource } from '../../auth/capabilities';
import type { AppTooOldDetails } from '../../core/contracts';
import { parseAppTooOld, parseAppTooOldResponse } from '../../core/http';
import type { AppPreferencesSnapshot } from '../../core/runtime/app-stores';
import {
  containsRemoteImageProxyUrl,
  isSafeBlockedMailHtmlDocument,
  parseMailTimestampMs,
  type CachedSafeMailHtmlDocument,
  type MailConversation,
  type MailFolderResource,
  type MailFollowUpCounts,
  type MailFollowUpListResponse,
  type MailListPageResult,
  type MailListSort,
  type MailMessageDetail,
} from '../../mail/domain';
import { isDiskFullError, type DiskFullGuard } from '../../storage/disk-full';
import type { StoreCoreBundle } from '../core/index';
import { createLinkedAbortSignal } from '../core/reconcile-coordinator';
import type { FenceToken } from '../core/tombstone-fence';
import {
  MailRequestError,
  type MailFetchOperations,
  type MailStoreApiClientMode,
} from './mail-fetch';
import type { MailPrefetchInboxTarget } from './mail-prefetch';
import {
  isKnownNonMailPushKind,
  isValidMailPushReference,
  isValidMailTargetId,
  resolveMailPushTarget,
} from './mail-push-target';

export type MailPushWarmStatus =
  | 'completed'
  | 'deferred_foreground'
  | 'not_found'
  | 'unauthorized'
  | 'app_too_old'
  | 'disk_full'
  | 'aborted'
  | 'stale_generation'
  | 'failed';

/**
 * Incremental step payload emitted right after each completed step of
 * `warmNewMailPush` or `warmFollowUpPush` so thin snapshot-bridge adapters can
 * update in-memory caches (`QueryClient`), record `latestSeq`, preserve
 * scrolled multi-page Inbox lists (`refetchType: 'none'`), and persist compact
 * launch snapshots immediately without re-reading SQLite.
 */
export type MailPushWarmStepEvent =
  | {
      readonly kind: 'folders';
      readonly items: readonly MailFolderResource[];
      readonly latestSeq: string | null;
    }
  | {
      readonly kind: 'inbox_page';
      readonly grouping: boolean;
      readonly sort: MailListSort;
      readonly page: MailListPageResult;
      readonly latestSeq: string | null;
      /**
       * Bridge hint: when a scrolled Inbox list already has `pages.length > 1`
       * in memory, invalidate it with `refetchType: 'none'` instead of
       * collapsing the user's loaded pages down to page 1.
       */
      readonly preserveScrolledPagesRefetchType: 'none';
    }
  | {
      readonly kind: 'follow_ups';
      readonly followUps: MailFollowUpListResponse;
      readonly latestSeq: string | null;
    }
  | {
      readonly kind: 'follow_up_counts';
      readonly counts: MailFollowUpCounts;
      readonly latestSeq: string | null;
    }
  | {
      readonly kind: 'message_detail';
      readonly messageId: string;
      readonly message: MailMessageDetail;
      readonly latestSeq: string | null;
    }
  | {
      readonly kind: 'safe_html';
      readonly messageId: string;
      readonly html: CachedSafeMailHtmlDocument;
      readonly latestSeq: string | null;
    }
  | {
      readonly kind: 'conversation';
      readonly threadId: string;
      readonly conversation: MailConversation;
      readonly latestSeq: string | null;
    };

export interface MailPushWarmBaseOptions {
  /** Opaque push reference (`prf_...` or legacy resource ID). */
  readonly reference: string;
  /** Optional server-capability override; defaults to `deps.getCapabilities?.()`. */
  readonly capabilities?: CapabilitySource;
  /** API client lane override (defaults to `'background'`). */
  readonly client?: MailStoreApiClientMode;
  readonly signal?: AbortSignal;
  /** Optional clock override (ISO string, epoch ms, or factory returning ms/ISO). */
  readonly now?: string | number | (() => number | string);
  /** Per-run `DiskFullGuard` override (defaults to `deps.core.createDiskFullGuard()`). */
  readonly diskFullGuard?: DiskFullGuard;
  /** Optional pre-captured rebuild generation override (defaults to `core.queue.captureGeneration()`). */
  readonly expectedGeneration?: number;
  /** When `true`, the app is open in the foreground; stop cleanly and defer to foreground sync. */
  readonly isForeground?: () => boolean;
  /** Invoked on HTTP `426 app_too_old` (preserving local data untouched per ADR-0037). */
  readonly onAppTooOld?: (details: AppTooOldDetails) => void;
  /** Incremental callback fired after each completed step commits to SQLite. */
  readonly onStep?: (event: MailPushWarmStepEvent) => void | Promise<void>;
}

export interface WarmNewMailPushOptions extends MailPushWarmBaseOptions {
  /**
   * Explicit conversation grouping override. Defaults to
   * `deps.getPreferences().mail_conversation_grouping` (fallback `true`).
   */
  readonly isGrouped?: boolean;
  /**
   * Optional explicit Inbox list variants (`grouping` + `sort`) to refresh.
   * Defaults to `[{ grouping: resolvedGrouping, sort: 'default' }]`.
   */
  readonly inboxTargets?: readonly MailPrefetchInboxTarget[];
}

export type WarmFollowUpPushOptions = MailPushWarmBaseOptions;

export interface WarmNewMailPushResult {
  readonly status: MailPushWarmStatus;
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
  readonly staleGeneration: boolean;
  readonly failedSteps: readonly string[];
}

export interface WarmFollowUpPushResult {
  readonly status: MailPushWarmStatus;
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
  readonly staleGeneration: boolean;
  readonly failedSteps: readonly string[];
}

export interface MailPushWarmDeps {
  readonly core: StoreCoreBundle;
  readonly apiClient: OutpostApiClient;
  readonly backgroundApiClient: OutpostApiClient;
  readonly fetches: MailFetchOperations;
  readonly getCapabilities?: () => CapabilitySource;
  readonly getPreferences?: () => Promise<AppPreferencesSnapshot>;
  readonly onBackgroundError?: (error: unknown) => void;
}

export interface MailPushWarmOperations {
  readonly warmNewMailPush: (options: WarmNewMailPushOptions) => Promise<WarmNewMailPushResult>;
  readonly warmFollowUpPush: (options: WarmFollowUpPushOptions) => Promise<WarmFollowUpPushResult>;
}

type FatalPushErrorOutcome =
  | 'disk_full'
  | 'app_too_old'
  | 'unauthorized'
  | 'stale_generation'
  | 'stopped'
  | null;

type EmitStepOutcome = 'ok' | 'disk_full' | 'stopped';

interface MailPushWarmRunContext {
  readonly clientMode: MailStoreApiClientMode;
  readonly effectiveCapabilities: CapabilitySource;
  readonly nowIso: string;
  readonly diskFullGuard: DiskFullGuard;
  readonly runGeneration: number;
  readonly signal: AbortSignal | undefined;
  readonly isForegroundActive: () => boolean;
  readonly isStaleGeneration: () => boolean;
  readonly isAborted: () => boolean;
  readonly isDiskFull: () => boolean;
  readonly shouldStop: () => boolean;
  readonly resolveBaseStatus: (failedStepsCount: number) => MailPushWarmStatus;
  readonly emitStep: (event: MailPushWarmStepEvent) => Promise<EmitStepOutcome>;
  readonly classifyError: (error: unknown) => FatalPushErrorOutcome;
  readonly handleHttpStatus: (
    status: number | undefined,
    appTooOld?: AppTooOldDetails,
  ) => FatalPushErrorOutcome;
  readonly cleanup: () => void;
}

interface PushMailTargetWarmResult {
  readonly fatalStatus: MailPushWarmStatus | null;
  readonly resolvedMessageId: string | null;
  readonly resolvedThreadId: string | null;
  readonly conversationsCached: number;
  readonly messagesCached: number;
  readonly safeHtmlCached: number;
  readonly skippedUnsafeHtmlCount: number;
}

// -----------------------------------------------------------------------------
// Pure helpers
// -----------------------------------------------------------------------------

function isPlainRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function resolveNowMs(now: MailPushWarmBaseOptions['now']): number {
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
  deps: Pick<MailPushWarmDeps, 'apiClient' | 'backgroundApiClient'>,
  mode: MailStoreApiClientMode,
): OutpostApiClient {
  return mode === 'background' ? deps.backgroundApiClient : deps.apiClient;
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

async function resolveGroupingPreference(
  deps: Pick<MailPushWarmDeps, 'getPreferences'>,
  explicit: boolean | undefined,
  signal: AbortSignal | undefined,
): Promise<boolean> {
  if (explicit !== undefined) {
    return explicit;
  }
  if (!deps.getPreferences || signal?.aborted) {
    return true;
  }
  let onAbort: (() => void) | undefined;
  const abortPromise = signal
    ? new Promise<null>((resolve) => {
        onAbort = () => resolve(null);
        signal.addEventListener('abort', onAbort, { once: true });
      })
    : null;
  try {
    const prefsPromise = deps.getPreferences().catch(() => null);
    const prefs = abortPromise
      ? await Promise.race([prefsPromise, abortPromise])
      : await prefsPromise;
    if (typeof prefs?.mail_conversation_grouping === 'boolean') {
      return prefs.mail_conversation_grouping;
    }
  } finally {
    if (signal && onAbort) {
      signal.removeEventListener('abort', onAbort);
    }
  }
  return true;
}

async function extractAppTooOldFromResponse(
  response: Response,
  errorBody: unknown,
): Promise<AppTooOldDetails> {
  if (isPlainRecord(errorBody)) {
    const parsed = parseAppTooOld(errorBody);
    if (parsed.minMobileProtocolRevision !== undefined) {
      return parsed;
    }
  }
  return parseAppTooOldResponse(response);
}

function createMailPushWarmRunContext(
  deps: MailPushWarmDeps,
  options: MailPushWarmBaseOptions,
  failedSteps: string[],
): MailPushWarmRunContext {
  const clientMode: MailStoreApiClientMode = options.client ?? 'background';
  const effectiveCapabilities =
    options.capabilities !== undefined ? options.capabilities : deps.getCapabilities?.();
  const nowMs = resolveNowMs(options.now);
  const nowIso = new Date(nowMs).toISOString();
  const diskFullGuard = options.diskFullGuard ?? deps.core.createDiskFullGuard();
  const runGeneration = options.expectedGeneration ?? deps.core.queue.captureGeneration();
  const linked = createLinkedAbortSignal(options.signal, deps.core.teardownSignal);
  const signal = linked.signal;

  let latchedForeground = false;
  let latchedStaleGeneration = false;
  let latchedAborted = false;

  const isForegroundActive = (): boolean => {
    if (latchedForeground) {
      return true;
    }
    if (options.isForeground?.()) {
      latchedForeground = true;
      return true;
    }
    return false;
  };
  const isStaleGeneration = (): boolean => {
    if (latchedStaleGeneration) {
      return true;
    }
    if (deps.core.cache.getRebuildGeneration() !== runGeneration) {
      latchedStaleGeneration = true;
      return true;
    }
    return false;
  };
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
  const shouldStop = (): boolean =>
    isForegroundActive() || isStaleGeneration() || isAborted() || isDiskFull();

  const resolveBaseStatus = (failedStepsCount: number): MailPushWarmStatus =>
    isForegroundActive()
      ? 'deferred_foreground'
      : isStaleGeneration()
        ? 'stale_generation'
        : isAborted()
          ? 'aborted'
          : isDiskFull()
            ? 'disk_full'
            : failedStepsCount > 0
              ? 'failed'
              : 'completed';

  const emitStep = async (event: MailPushWarmStepEvent): Promise<EmitStepOutcome> => {
    if (shouldStop()) {
      return isDiskFull() ? 'disk_full' : 'stopped';
    }
    if (!options.onStep) {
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

  const reportDownstreamAppTooOld = (details: AppTooOldDetails | undefined): void => {
    // Only forward downstream 426 details when `minMobileProtocolRevision` was
    // parsed so an empty `{}` fallback never overwrites a richer revision
    // already recorded by the background HTTP wrapper (ADR-0037).
    if (details?.minMobileProtocolRevision !== undefined) {
      options.onAppTooOld?.(details);
    }
  };

  const handleHttpStatus = (
    status: number | undefined,
    appTooOld?: AppTooOldDetails,
  ): FatalPushErrorOutcome => {
    if (status === 426) {
      reportDownstreamAppTooOld(appTooOld);
      return 'app_too_old';
    }
    if (status === 401) {
      return 'unauthorized';
    }
    return null;
  };

  const classifyError = (error: unknown): FatalPushErrorOutcome => {
    if (isDiskFullError(error) || isDiskFull()) {
      return 'disk_full';
    }
    if (isAPIError(error)) {
      if (error.status === 426) {
        reportDownstreamAppTooOld(parseAppTooOld(error.problem));
        return 'app_too_old';
      }
      if (error.status === 401) {
        return 'unauthorized';
      }
    }
    if (error instanceof MailRequestError) {
      if (error.status === 426) {
        reportDownstreamAppTooOld(error.appTooOld);
        return 'app_too_old';
      }
      if (error.status === 401) {
        return 'unauthorized';
      }
    }
    if (isStaleGeneration()) {
      return 'stale_generation';
    }
    if (shouldStop()) {
      return 'stopped';
    }
    return null;
  };

  return {
    clientMode,
    effectiveCapabilities,
    nowIso,
    diskFullGuard,
    runGeneration,
    signal,
    isForegroundActive,
    isStaleGeneration,
    isAborted,
    isDiskFull,
    shouldStop,
    resolveBaseStatus,
    emitStep,
    classifyError,
    handleHttpStatus,
    cleanup: linked.cleanup,
  };
}

function fatalOutcomeToStatus(
  fatal: FatalPushErrorOutcome,
  run: MailPushWarmRunContext,
): MailPushWarmStatus | null {
  if (!fatal) {
    return null;
  }
  if (fatal === 'stopped') {
    return run.resolveBaseStatus(0);
  }
  return fatal;
}

// -----------------------------------------------------------------------------
// Shared target message + safe HTML + parent conversation warmer
// -----------------------------------------------------------------------------

async function warmPushMailTarget(
  deps: MailPushWarmDeps,
  run: MailPushWarmRunContext,
  failedSteps: string[],
  initial: {
    readonly messageId: string | null;
    readonly threadId: string | null;
  },
): Promise<PushMailTargetWarmResult> {
  let resolvedMessageId = initial.messageId;
  let resolvedThreadId = initial.threadId;
  let conversationsCached = 0;
  let messagesCached = 0;
  let safeHtmlCached = 0;
  let skippedUnsafeHtmlCount = 0;
  let fatalStatus: MailPushWarmStatus | null = null;

  const prefetchMessageAndSafeHtml = async (messageId: string): Promise<string | null> => {
    if (run.shouldStop() || fatalStatus) {
      return null;
    }

    let detail: MailMessageDetail | null = null;
    const msgFenceToken = deps.core.fences.captureFetchToken();
    try {
      const msgRes = await deps.fetches.fetchMessageDetail({
        messageId,
        client: run.clientMode,
        priority: 'background',
        signal: run.signal,
        diskFullGuard: run.diskFullGuard,
        expectedGeneration: run.runGeneration,
        fenceToken: msgFenceToken,
        capabilities: run.effectiveCapabilities,
        now: run.nowIso,
        persist: true,
      });

      const statusFatal = fatalOutcomeToStatus(
        run.handleHttpStatus(msgRes.status, msgRes.appTooOld),
        run,
      );
      if (statusFatal) {
        fatalStatus = statusFatal;
        return null;
      }
      if (msgRes.cacheWrite.skipReason === 'disk_full' || run.isDiskFull()) {
        fatalStatus = 'disk_full';
        return null;
      }
      if (msgRes.cacheWrite.skipReason === 'stale_generation' || run.isStaleGeneration()) {
        fatalStatus = 'stale_generation';
        return null;
      }
      if (run.shouldStop()) {
        return null;
      }
      if (msgRes.notFound) {
        return null;
      }
      if (
        msgRes.fromCache ||
        !msgRes.message ||
        (msgRes.status !== undefined && msgRes.status >= 400)
      ) {
        failedSteps.push(`mail:message:${messageId}`);
      } else {
        detail = msgRes.message;
        messagesCached += msgRes.cacheWrite.writtenCount;
        if (msgRes.cacheWrite.status === 'failed') {
          failedSteps.push(`mail:message:${messageId}`);
        } else if (msgRes.cacheWrite.committed) {
          const stepOutcome = await run.emitStep({
            kind: 'message_detail',
            messageId: detail.id,
            message: detail,
            latestSeq: msgRes.latestSeq,
          });
          if (stepOutcome !== 'ok') {
            if (stepOutcome === 'disk_full') {
              fatalStatus = 'disk_full';
            }
            return detail.thread_id || null;
          }
        }
      }
    } catch (error) {
      const fatal = fatalOutcomeToStatus(run.classifyError(error), run);
      if (fatal) {
        fatalStatus = fatal;
        return null;
      }
      deps.onBackgroundError?.(error);
      failedSteps.push(`mail:message:${messageId}`);
    }

    if (run.shouldStop() || fatalStatus) {
      return detail?.thread_id || null;
    }

    const shouldFetchHtml = detail ? Boolean(detail.has_html) : true;
    if (shouldFetchHtml) {
      const htmlFenceToken = deps.core.fences.captureFetchToken();
      try {
        const htmlRes = await deps.fetches.fetchMessageHtml({
          messageId,
          loadRemote: false,
          threadId: detail?.thread_id || resolvedThreadId,
          folderId: detail?.folder_id || null,
          accountId: detail?.account_id || null,
          client: run.clientMode,
          priority: 'background',
          signal: run.signal,
          diskFullGuard: run.diskFullGuard,
          expectedGeneration: run.runGeneration,
          fenceToken: htmlFenceToken,
          capabilities: run.effectiveCapabilities,
          now: run.nowIso,
          persist: true,
        });
        if (htmlRes.cacheWrite.skipReason === 'disk_full' || run.isDiskFull()) {
          fatalStatus = 'disk_full';
          return detail?.thread_id || null;
        }
        if (htmlRes.cacheWrite.skipReason === 'stale_generation' || run.isStaleGeneration()) {
          fatalStatus = 'stale_generation';
          return detail?.thread_id || null;
        }
        if (run.shouldStop()) {
          return detail?.thread_id || null;
        }
        if (htmlRes.notFound) {
          return detail?.thread_id || null;
        }
        if (
          htmlRes.html &&
          (htmlRes.cacheWrite.rejectedReason === 'invalid_document' ||
            htmlRes.cacheWrite.rejectedReason === 'load_remote_requested' ||
            !isSafeBlockedMailHtmlDocument(htmlRes.html) ||
            containsRemoteImageProxyUrl(htmlRes.html.html))
        ) {
          skippedUnsafeHtmlCount += 1;
          return detail?.thread_id || null;
        }
        if (htmlRes.hasUnresolvedInlineImages) {
          failedSteps.push(`mail:html:${messageId}`);
          return detail?.thread_id || null;
        }
        if (
          htmlRes.cacheWrite.committed &&
          htmlRes.cacheWrite.writtenCount > 0 &&
          htmlRes.html &&
          isSafeBlockedMailHtmlDocument(htmlRes.html)
        ) {
          safeHtmlCached += 1;
          const stepOutcome = await run.emitStep({
            kind: 'safe_html',
            messageId,
            html: htmlRes.html,
            latestSeq: htmlRes.latestSeq,
          });
          if (stepOutcome === 'disk_full') {
            fatalStatus = 'disk_full';
          }
        } else if (htmlRes.cacheWrite.status === 'failed') {
          failedSteps.push(`mail:html:${messageId}`);
        }
      } catch (error) {
        const fatal = fatalOutcomeToStatus(run.classifyError(error), run);
        if (fatal) {
          fatalStatus = fatal;
          return detail?.thread_id || null;
        }
        deps.onBackgroundError?.(error);
        failedSteps.push(`mail:html:${messageId}`);
      }
    }

    return detail?.thread_id || null;
  };

  const prefetchConversation = async (threadId: string): Promise<MailConversation | null> => {
    if (run.shouldStop() || fatalStatus) {
      return null;
    }

    const convFenceToken = deps.core.fences.captureFetchToken();
    try {
      const convRes = await deps.fetches.fetchConversation({
        threadId,
        client: run.clientMode,
        priority: 'background',
        signal: run.signal,
        diskFullGuard: run.diskFullGuard,
        expectedGeneration: run.runGeneration,
        fenceToken: convFenceToken,
        capabilities: run.effectiveCapabilities,
        now: run.nowIso,
        persist: true,
      });

      const statusFatal = fatalOutcomeToStatus(
        run.handleHttpStatus(convRes.status, convRes.appTooOld),
        run,
      );
      if (statusFatal) {
        fatalStatus = statusFatal;
        return null;
      }
      if (convRes.cacheWrite.skipReason === 'disk_full' || run.isDiskFull()) {
        fatalStatus = 'disk_full';
        return null;
      }
      if (convRes.cacheWrite.skipReason === 'stale_generation' || run.isStaleGeneration()) {
        fatalStatus = 'stale_generation';
        return null;
      }
      if (run.shouldStop()) {
        return null;
      }
      if (convRes.notFound) {
        return null;
      }
      if (
        convRes.fromCache ||
        !convRes.conversation ||
        (convRes.status !== undefined && convRes.status >= 400)
      ) {
        failedSteps.push(`mail:conversation:${threadId}`);
        return null;
      }

      const conv = convRes.conversation;
      if (convRes.cacheWrite.status === 'failed') {
        failedSteps.push(`mail:conversation:${threadId}`);
        return conv;
      }
      if (convRes.cacheWrite.committed) {
        conversationsCached += 1;
        const stepOutcome = await run.emitStep({
          kind: 'conversation',
          threadId: conv.id,
          conversation: conv,
          latestSeq: convRes.latestSeq,
        });
        if (stepOutcome === 'disk_full') {
          fatalStatus = 'disk_full';
        }
      }
      return conv;
    } catch (error) {
      const fatal = fatalOutcomeToStatus(run.classifyError(error), run);
      if (fatal) {
        fatalStatus = fatal;
        return null;
      }
      deps.onBackgroundError?.(error);
      failedSteps.push(`mail:conversation:${threadId}`);
      return null;
    }
  };

  if (resolvedMessageId) {
    const discoveredThreadId = await prefetchMessageAndSafeHtml(resolvedMessageId);
    const threadToPrefetch = discoveredThreadId || resolvedThreadId;
    if (threadToPrefetch) {
      resolvedThreadId = threadToPrefetch;
      if (!run.shouldStop() && !fatalStatus) {
        await prefetchConversation(threadToPrefetch);
      }
    }
  } else if (resolvedThreadId) {
    const conv = await prefetchConversation(resolvedThreadId);
    const convMessages = conv?.messages ?? [];
    const newestMsg = convMessages.reduce<NonNullable<MailConversation['messages']>[number] | null>(
      (best, cur) => {
        if (!best) {
          return cur;
        }
        return parseMailTimestampMs(cur.received_at) >= parseMailTimestampMs(best.received_at)
          ? cur
          : best;
      },
      null,
    );
    if (newestMsg?.id && !run.shouldStop() && !fatalStatus) {
      resolvedMessageId = newestMsg.id;
      await prefetchMessageAndSafeHtml(newestMsg.id);
    }
  }

  return {
    fatalStatus,
    resolvedMessageId,
    resolvedThreadId,
    conversationsCached,
    messagesCached,
    safeHtmlCached,
    skippedUnsafeHtmlCount,
  };
}

function filterUnfencedInboxPage(
  deps: Pick<MailPushWarmDeps, 'core'>,
  page: MailListPageResult,
  fenceToken: FenceToken,
): MailListPageResult {
  const { fences } = deps.core;
  const filteredItems = page.items.filter((item) => {
    if (item.id && fences.isIdFenced('mail', item.id, fenceToken)) {
      return false;
    }
    if (item.threadId && fences.isIdFenced('mail', item.threadId, fenceToken)) {
      return false;
    }
    if (item.accountId && fences.isIdFenced('mail', item.accountId, fenceToken)) {
      return false;
    }
    if (item.folderId && fences.isIdFenced('mail', item.folderId, fenceToken)) {
      return false;
    }
    return true;
  });
  if (filteredItems.length === page.items.length) {
    return page;
  }
  return {
    ...page,
    items: filteredItems,
    totalCount: filteredItems.length,
  };
}

// -----------------------------------------------------------------------------
// 1. warmNewMailPush (`mail`)
// -----------------------------------------------------------------------------

/**
 * Store-owned visible-push new-mail (`mail`) cache warmer (`Spec #1778`,
 * `ADR-0026`, `ADR-0034`, `ADR-0036`, `ADR-0037`, `ADR-0040`):
 *
 * 1. Resolves the opaque push `reference` via
 *    `GET /api/v1/push/notifications/{reference}?type=mail`.
 * 2. Refreshes folder metadata (best-effort) and the Inbox list
 *    (`unified:all_inboxes`) into `cache.db`, emitting incremental `onStep`
 *    events carrying `latestSeq` and scrolled-Inbox `refetchType: 'none'` hints
 *    (even on `404`/`410` expired references, before returning `'not_found'`).
 * 3. Warms the notified message JSON, strictly blocked ADR-0034 safe HTML
 *    (`load_remote=false`, never persisting signed remote-image proxy URLs),
 *    and parent conversation JSON into `cache.db`.
 *
 * Strictly React-free and `QueryClient`-free. Honors `426 app_too_old`, `401`,
 * `isForeground()` deferral, `expectedGeneration`, `teardownSignal`, and
 * per-run `DiskFullGuard`.
 */
export async function warmNewMailPushInStore(
  deps: MailPushWarmDeps,
  options: WarmNewMailPushOptions,
): Promise<WarmNewMailPushResult> {
  const reference = options.reference.trim();
  const failedSteps: string[] = [];
  const run = createMailPushWarmRunContext(deps, options, failedSteps);

  let resolvedMessageId: string | null = null;
  let resolvedThreadId: string | null = null;
  let notificationResolved = false;
  let referenceNotFound = false;
  let inboxSynced = false;
  let conversationsCached = 0;
  let messagesCached = 0;
  let safeHtmlCached = 0;
  let skippedUnsafeHtmlCount = 0;

  const makeResult = (overrideStatus?: MailPushWarmStatus): WarmNewMailPushResult => {
    const status = overrideStatus ?? run.resolveBaseStatus(failedSteps.length);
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
      stoppedOnDiskFull: run.isDiskFull() || status === 'disk_full',
      aborted: run.isAborted() || status === 'aborted',
      staleGeneration: run.isStaleGeneration() || status === 'stale_generation',
      failedSteps,
    };
  };

  try {
    if (!isValidMailPushReference(reference)) {
      return makeResult('not_found');
    }
    if (run.shouldStop()) {
      return makeResult();
    }

    // 1. Resolve opaque push reference (`GET /api/v1/push/notifications/{id}?type=mail`).
    const apiClient = selectApiClient(deps, run.clientMode);
    try {
      const refRes = await apiClient.GET('/api/v1/push/notifications/{id}', {
        params: {
          path: { id: reference },
          query: { type: 'mail' },
        },
        signal: run.signal,
      });
      if (run.shouldStop()) {
        return makeResult();
      }
      if (refRes.response.status === 426) {
        const details = await extractAppTooOldFromResponse(refRes.response, refRes.error);
        options.onAppTooOld?.(details);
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
        const resolvedTarget = resolveMailPushTarget({
          url: detail.url,
          target_kind: detail.target_kind,
          target_id: detail.target_id,
          event_type: detail.event_type ?? detail.type ?? 'mail',
        });
        if (resolvedTarget?.kind === 'email-message') {
          resolvedMessageId = resolvedTarget.id;
        } else if (resolvedTarget?.kind === 'email-thread') {
          resolvedThreadId = resolvedTarget.id;
        } else if (
          !isKnownNonMailPushKind(detail.target_kind) &&
          typeof detail.id === 'string' &&
          isValidMailTargetId(detail.id.trim())
        ) {
          const fallbackId = detail.id.trim();
          if (fallbackId.startsWith('thr_')) {
            resolvedThreadId = fallbackId;
          } else {
            resolvedMessageId = fallbackId;
          }
        }
      }
    } catch (error) {
      const fatal = fatalOutcomeToStatus(run.classifyError(error), run);
      if (fatal) {
        return makeResult(fatal);
      }
      if (!(error instanceof Error && error.name === 'AbortError')) {
        deps.onBackgroundError?.(error);
      }
      failedSteps.push('push:reference');
      return makeResult('failed');
    }

    if (run.shouldStop()) {
      return makeResult();
    }

    // 2. Refresh folder counts (best-effort) + Inbox list (`unified:all_inboxes`).
    try {
      const foldersRes = await deps.fetches.fetchFolders({
        client: run.clientMode,
        priority: 'background',
        signal: run.signal,
        diskFullGuard: run.diskFullGuard,
        expectedGeneration: run.runGeneration,
        fenceToken: deps.core.fences.captureFetchToken(),
        capabilities: run.effectiveCapabilities,
        now: run.nowIso,
      });
      if (foldersRes.cacheWrite.skipReason === 'disk_full' || run.isDiskFull()) {
        return makeResult('disk_full');
      }
      if (foldersRes.cacheWrite.skipReason === 'stale_generation' || run.isStaleGeneration()) {
        return makeResult('stale_generation');
      }
      if (run.shouldStop()) {
        return makeResult();
      }
      if (!foldersRes.fromCache && foldersRes.cacheWrite.committed) {
        const stepOutcome = await run.emitStep({
          kind: 'folders',
          items: foldersRes.data,
          latestSeq: foldersRes.latestSeq,
        });
        if (stepOutcome !== 'ok') {
          return makeResult(stepOutcome === 'disk_full' ? 'disk_full' : undefined);
        }
      }
    } catch (error) {
      const fatal = fatalOutcomeToStatus(run.classifyError(error), run);
      if (fatal) {
        return makeResult(fatal);
      }
      // Folder metadata refresh is best-effort and never blocks Inbox/message warming.
    }

    if (run.shouldStop()) {
      return makeResult();
    }

    const resolvedGrouping = await resolveGroupingPreference(deps, options.isGrouped, run.signal);
    if (run.shouldStop()) {
      return makeResult();
    }

    const targetInboxVariants =
      options.inboxTargets && options.inboxTargets.length > 0
        ? dedupeInboxTargets(options.inboxTargets)
        : [{ grouping: resolvedGrouping, sort: 'default' as const }];

    for (const variant of targetInboxVariants) {
      if (run.shouldStop()) {
        return makeResult();
      }
      try {
        const inboxFenceToken = deps.core.fences.captureFetchToken();
        const pageRes = await deps.fetches.fetchListPage({
          selection: { kind: 'unified', id: 'all_inboxes' },
          grouping: variant.grouping,
          sort: variant.sort,
          client: run.clientMode,
          priority: 'background',
          signal: run.signal,
          diskFullGuard: run.diskFullGuard,
          expectedGeneration: run.runGeneration,
          fenceToken: inboxFenceToken,
          capabilities: run.effectiveCapabilities,
          now: run.nowIso,
        });
        if (pageRes.cacheWrite.skipReason === 'disk_full' || run.isDiskFull()) {
          return makeResult('disk_full');
        }
        if (pageRes.cacheWrite.skipReason === 'stale_generation' || run.isStaleGeneration()) {
          return makeResult('stale_generation');
        }
        if (run.shouldStop()) {
          return makeResult();
        }
        if (pageRes.fromCache || pageRes.cacheWrite.status === 'failed') {
          failedSteps.push('mail:all_inboxes');
          continue;
        }
        // When every row on a non-empty page was fenced or stale, nothing committed
        // to SQLite; skip emitting stale/fenced items back into React Query.
        if (pageRes.cacheWrite.status === 'skipped') {
          continue;
        }
        const safePage =
          pageRes.cacheWrite.skippedFencedCount > 0
            ? filterUnfencedInboxPage(deps, pageRes.page, inboxFenceToken)
            : pageRes.page;
        inboxSynced = true;
        const stepOutcome = await run.emitStep({
          kind: 'inbox_page',
          grouping: variant.grouping,
          sort: variant.sort,
          page: safePage,
          latestSeq: pageRes.latestSeq,
          preserveScrolledPagesRefetchType: 'none',
        });
        if (stepOutcome !== 'ok') {
          return makeResult(stepOutcome === 'disk_full' ? 'disk_full' : undefined);
        }
      } catch (error) {
        const fatal = fatalOutcomeToStatus(run.classifyError(error), run);
        if (fatal) {
          return makeResult(fatal);
        }
        failedSteps.push('mail:all_inboxes');
      }
    }

    if (run.shouldStop()) {
      return makeResult();
    }
    if (referenceNotFound) {
      return makeResult('not_found');
    }
    if (notificationResolved) {
      return makeResult();
    }

    // 3. Warm target message detail, safe load_remote=false HTML, and parent conversation.
    const warmed = await warmPushMailTarget(deps, run, failedSteps, {
      messageId: resolvedMessageId,
      threadId: resolvedThreadId,
    });
    resolvedMessageId = warmed.resolvedMessageId;
    resolvedThreadId = warmed.resolvedThreadId;
    conversationsCached = warmed.conversationsCached;
    messagesCached = warmed.messagesCached;
    safeHtmlCached = warmed.safeHtmlCached;
    skippedUnsafeHtmlCount = warmed.skippedUnsafeHtmlCount;

    if (warmed.fatalStatus) {
      return makeResult(warmed.fatalStatus);
    }

    return makeResult();
  } finally {
    run.cleanup();
  }
}

// -----------------------------------------------------------------------------
// 2. warmFollowUpPush (`mail_followup`)
// -----------------------------------------------------------------------------

/**
 * Store-owned visible-push Follow-up Reminder (`mail_followup`) cache warmer
 * (`Spec #1778`, `#1407`, `ADR-0026`, `ADR-0034`, `ADR-0036`, `ADR-0037`,
 * `ADR-0040`):
 *
 * 1. Resolves the opaque push `reference` via
 *    `GET /api/v1/push/notifications/{reference}?type=mail_followup`.
 * 2. When the push reference already identifies a sent message or thread, warms
 *    that exact target FIRST before refreshing follow-ups lists and counts so
 *    an immediate tap or wake expiry lands on a hot SQLite record.
 * 3. Refreshes Follow-ups list (`GET /api/v1/mail/follow-ups`) into `cache.db`,
 *    resolves `mfu_*` references to their `sent_message_id`/`thread_id` and
 *    warms that target before fetching badge counts
 *    (`GET /api/v1/mail/follow-ups/counts`).
 *
 * Strictly React-free and `QueryClient`-free. Honors `426 app_too_old`, `401`,
 * `404`/`410`, `isForeground()` deferral, `expectedGeneration`,
 * `teardownSignal`, and per-run `DiskFullGuard`.
 */
export async function warmFollowUpPushInStore(
  deps: MailPushWarmDeps,
  options: WarmFollowUpPushOptions,
): Promise<WarmFollowUpPushResult> {
  const reference = options.reference.trim();
  const failedSteps: string[] = [];
  const run = createMailPushWarmRunContext(deps, options, failedSteps);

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

  const makeResult = (overrideStatus?: MailPushWarmStatus): WarmFollowUpPushResult => {
    const status = overrideStatus ?? run.resolveBaseStatus(failedSteps.length);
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
      stoppedOnDiskFull: run.isDiskFull() || status === 'disk_full',
      aborted: run.isAborted() || status === 'aborted',
      staleGeneration: run.isStaleGeneration() || status === 'stale_generation',
      failedSteps,
    };
  };

  try {
    if (!isValidMailPushReference(reference)) {
      return makeResult('not_found');
    }
    if (run.shouldStop()) {
      return makeResult();
    }

    // 1. Resolve opaque push reference (`GET /api/v1/push/notifications/{id}?type=mail_followup`).
    const apiClient = selectApiClient(deps, run.clientMode);
    try {
      const refRes = await apiClient.GET('/api/v1/push/notifications/{id}', {
        params: {
          path: { id: reference },
          query: { type: 'mail_followup' },
        },
        signal: run.signal,
      });
      if (run.shouldStop()) {
        return makeResult();
      }
      if (refRes.response.status === 426) {
        const details = await extractAppTooOldFromResponse(refRes.response, refRes.error);
        options.onAppTooOld?.(details);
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
        const resolvedTarget = resolveMailPushTarget({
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
    } catch (error) {
      const fatal = fatalOutcomeToStatus(run.classifyError(error), run);
      if (fatal) {
        return makeResult(fatal);
      }
      if (!(error instanceof Error && error.name === 'AbortError')) {
        deps.onBackgroundError?.(error);
      }
      failedSteps.push('push:reference');
      return makeResult('failed');
    }

    if (run.shouldStop()) {
      return makeResult();
    }

    const warmResolvedMailTarget = async (): Promise<MailPushWarmStatus | null> => {
      if (run.shouldStop() || referenceNotFound || notificationResolved) {
        return null;
      }
      if (!resolvedMessageId && !resolvedThreadId) {
        return null;
      }
      const warmed = await warmPushMailTarget(deps, run, failedSteps, {
        messageId: resolvedMessageId,
        threadId: resolvedThreadId,
      });
      resolvedMessageId = warmed.resolvedMessageId;
      resolvedThreadId = warmed.resolvedThreadId;
      conversationsCached += warmed.conversationsCached;
      messagesCached += warmed.messagesCached;
      safeHtmlCached += warmed.safeHtmlCached;
      skippedUnsafeHtmlCount += warmed.skippedUnsafeHtmlCount;
      return warmed.fatalStatus;
    };

    // 2. When the push reference already identifies a sent message or thread,
    //    warm that exact target FIRST before refreshing follow-ups lists & counts.
    let warmedTarget = false;
    if (!referenceNotFound && !notificationResolved && (resolvedMessageId || resolvedThreadId)) {
      const fatal = await warmResolvedMailTarget();
      warmedTarget = true;
      if (fatal) {
        return makeResult(fatal);
      }
    }

    if (run.shouldStop()) {
      return makeResult();
    }

    // 3. Refresh Follow-ups list (`GET /api/v1/mail/follow-ups`) into cache.db.
    let followUpItems: readonly {
      readonly id?: string;
      readonly sent_message_id?: string;
      readonly thread_id?: string;
    }[] = [];
    try {
      const followUpsRes = await deps.fetches.fetchFollowUps({
        client: run.clientMode,
        priority: 'background',
        signal: run.signal,
        diskFullGuard: run.diskFullGuard,
        expectedGeneration: run.runGeneration,
        fenceToken: deps.core.fences.captureFetchToken(),
        capabilities: run.effectiveCapabilities,
        now: run.nowIso,
      });
      if (followUpsRes.cacheWrite.skipReason === 'disk_full' || run.isDiskFull()) {
        return makeResult('disk_full');
      }
      if (followUpsRes.cacheWrite.skipReason === 'stale_generation' || run.isStaleGeneration()) {
        return makeResult('stale_generation');
      }
      if (run.shouldStop()) {
        return makeResult();
      }
      if (followUpsRes.fromCache || followUpsRes.cacheWrite.status === 'failed') {
        failedSteps.push('mail:follow_ups');
      } else {
        followUpsSynced = true;
        followUpItems = [...(followUpsRes.data.due ?? []), ...(followUpsRes.data.waiting ?? [])];
        if (followUpsRes.cacheWrite.committed) {
          const stepOutcome = await run.emitStep({
            kind: 'follow_ups',
            followUps: followUpsRes.data,
            latestSeq: followUpsRes.latestSeq,
          });
          if (stepOutcome !== 'ok') {
            return makeResult(stepOutcome === 'disk_full' ? 'disk_full' : undefined);
          }
        }
      }
    } catch (error) {
      const fatal = fatalOutcomeToStatus(run.classifyError(error), run);
      if (fatal) {
        return makeResult(fatal);
      }
      if (!(error instanceof MailRequestError && error.status === 404)) {
        failedSteps.push('mail:follow_ups');
      }
    }

    if (run.shouldStop()) {
      return makeResult();
    }

    // 4. If the push detail only carried `mfu_*`, locate its sent message / thread
    //    from the refreshed Follow-ups list and warm it immediately before counts.
    if (!warmedTarget && !referenceNotFound && !notificationResolved && !run.shouldStop()) {
      if (!resolvedMessageId && !resolvedThreadId && resolvedFollowUpId) {
        const matched = followUpItems.find((item) => item.id === resolvedFollowUpId);
        if (matched?.sent_message_id?.trim()) {
          resolvedMessageId = matched.sent_message_id.trim();
        }
        if (matched?.thread_id?.trim()) {
          resolvedThreadId = matched.thread_id.trim();
        }
      }
      const fatal = await warmResolvedMailTarget();
      if (fatal) {
        return makeResult(fatal);
      }
    }

    // 5. Refresh Follow-up badge counts (best-effort).
    if (!run.shouldStop()) {
      try {
        const countsRes = await deps.fetches.fetchFollowUpCounts({
          client: run.clientMode,
          priority: 'background',
          signal: run.signal,
          diskFullGuard: run.diskFullGuard,
          expectedGeneration: run.runGeneration,
          fenceToken: deps.core.fences.captureFetchToken(),
          capabilities: run.effectiveCapabilities,
          now: run.nowIso,
        });
        if (countsRes.cacheWrite.skipReason === 'disk_full' || run.isDiskFull()) {
          return makeResult('disk_full');
        }
        if (countsRes.cacheWrite.skipReason === 'stale_generation' || run.isStaleGeneration()) {
          return makeResult('stale_generation');
        }
        if (run.shouldStop()) {
          return makeResult();
        }
        if (!countsRes.fromCache && countsRes.cacheWrite.committed) {
          const stepOutcome = await run.emitStep({
            kind: 'follow_up_counts',
            counts: countsRes.data,
            latestSeq: countsRes.latestSeq,
          });
          if (stepOutcome !== 'ok') {
            return makeResult(stepOutcome === 'disk_full' ? 'disk_full' : undefined);
          }
        }
      } catch (error) {
        const fatal = fatalOutcomeToStatus(run.classifyError(error), run);
        if (fatal) {
          return makeResult(fatal);
        }
        // Best-effort badge counts refresh; never blocks item warming.
      }
    }

    if (run.shouldStop()) {
      return makeResult();
    }
    if (referenceNotFound) {
      return makeResult('not_found');
    }

    return makeResult();
  } finally {
    run.cleanup();
  }
}

/**
 * Creates bound `MailPushWarmOperations` scoped to one `(Instance, User)` Mail
 * store instance (`ADR-0036`).
 */
export function createMailPushWarmOperations(deps: MailPushWarmDeps): MailPushWarmOperations {
  return {
    warmNewMailPush: (options) => warmNewMailPushInStore(deps, options),
    warmFollowUpPush: (options) => warmFollowUpPushInStore(deps, options),
  };
}
