import { LATEST_SEQ_HEADER, parseLatestSeq, type OutpostApiClient } from '@outpost/api-client';

import { MOBILE_CAPABILITIES, hasCapability, type CapabilitySource } from '../../auth/capabilities';
import type { AppTooOldDetails } from '../../core/contracts';
import { parseAppTooOld, parseAppTooOldResponse } from '../../core/http';
import type { AuthenticatedHttpTransport } from '../../core/runtime/app-stores';
import {
  MAIL_CACHED_ACCOUNTS_KEY,
  MAIL_CACHED_DRAFTS_VIEW_KEY,
  MAIL_CACHED_FOLDERS_KEY,
  MAIL_CACHED_FOLLOW_UPS_KEY,
  MAIL_CACHED_FOLLOW_UP_COUNTS_KEY,
  MAIL_CACHED_OUTBOX_KEY,
  MAIL_CACHED_SCHEDULED_KEY,
  MAIL_CACHED_SNOOZE_COUNTS_KEY,
  MAIL_CACHED_VIEWS_KEY,
  MAIL_CACHED_VIPS_KEY,
  computeMinNonPinnedTimestampMs,
  isCacheMailCursor,
  isSafeBlockedMailHtmlDocument,
  normalizeConversationSummary,
  normalizeMessageSummary,
  resolveEffectiveMailLatestAt,
  resolveFolderRole,
  type CachedSafeMailHtmlDocument,
  type MailAccountResource,
  type MailCachedConversationInput,
  type MailCachedMessageInput,
  type MailConversation,
  type MailConversationSummary,
  type MailDraftsViewPage,
  type MailFolderResource,
  type MailFollowUpCounts,
  type MailFollowUpListResponse,
  type MailListPageResult,
  type MailListSort,
  type MailMessageDetail,
  type MailMessageSummary,
  type MailOutboxResource,
  type MailScheduledPage,
  type MailSelection,
  type MailSnoozeCounts,
  type MailVIPListResponse,
  type MailViewResource,
} from '../../mail/domain';
import {
  fetchAndPrepareMailHtml,
  prepareMailHtmlDocument,
  type MailMessageHtmlResource,
  type PreparedMailHtml,
} from '../../mail/html-pipeline';
import { DEFAULT_FTS_WRITE_CHUNK_SIZE, type CacheOperationPriority } from '../../storage/cache-db';
import type { StoreCoreBundle } from '../core/index';
import type { FenceToken } from '../core/tombstone-fence';
import type {
  StoreFetchWriteOptions,
  StoreWriteOutcome,
  StoreWriteSkipReason,
} from '../core/types';
import type { StoreWriteBaseOptions, StoreWriteLaneScope } from '../core/write-queue';
import {
  patchOrDeleteParentConversationAfterMessageDeleteTx,
  patchStaleThreadDetailAfterMessageDeleteTx,
  type CachedConversationPatchRow,
} from './mail-conversation-patch';
import {
  readCachedMailAccounts,
  readCachedMailDraftsView,
  readCachedMailFolders,
  readCachedMailFollowUpCounts,
  readCachedMailFollowUps,
  readCachedMailOutbox,
  readCachedMailScheduled,
  readCachedMailSnoozeCounts,
  readCachedMailViews,
  readCachedMailVips,
  readMailConversation,
  readMailListPage,
  readMailMessageDetail,
  readMailSafeHtml,
  writeMailMetadataValueTx,
} from './mail-reads';
import {
  mapMailConversationsToSearchItems,
  mapMailMessagesToSearchItems,
  recordMailSearchItemsCommitted,
  upsertMailSearchItemsTx,
  type MailSearchUpsertTxResult,
} from './mail-search-index';
import {
  DEFAULT_MAIL_WRITE_CHUNK_SIZE,
  MAIL_WRITE_LANE,
  dedupeMailIds,
  evictMailByFolderTx,
  evictMailByThreadTx,
  evictMailMessagesTx,
  reconcileMailConversationViewLinksTx,
  reconcileMailMessageViewLinksTx,
  saveMailSafeHtmlTx,
  upsertMailConversationsTx,
  upsertMailMessagesTx,
  type SaveMailSafeHtmlRejectReason,
  type UpsertMailConversationsTxResult,
  type UpsertMailMessagesTxResult,
} from './mail-sqlite';
import {
  mailConversationViewReconcileEpochKey,
  mailMessageViewReconcileEpochKey,
  type MailWriteEpochTracker,
} from './mail-write-epoch';

/** Default page size for Mail list fetches. */
export const DEFAULT_MAIL_FETCH_LIST_LIMIT = 50;

export type MailStoreApiClientMode = 'foreground' | 'background';
export type MailStoreCacheWriteStatus = 'committed' | 'scheduled' | 'skipped' | 'failed' | 'none';

export interface MailStoreCacheWriteResult {
  readonly status: MailStoreCacheWriteStatus;
  readonly committed: boolean;
  readonly skipReason?: StoreWriteSkipReason;
  readonly writtenCount: number;
  readonly skippedFencedCount: number;
  readonly skippedStaleCount: number;
  readonly rejectedReason?: SaveMailSafeHtmlRejectReason | null;
  readonly location?: 'indexed' | 'legacy' | null;
}

export class MailRequestError extends Error {
  readonly status: number;
  readonly code?: string;
  readonly appTooOld?: AppTooOldDetails;

  constructor(status: number, message: string, code?: string, appTooOld?: AppTooOldDetails) {
    super(message);
    this.name = 'MailRequestError';
    this.status = status;
    this.code = code;
    if (appTooOld !== undefined) {
      this.appTooOld = appTooOld;
    }
  }
}

export interface MailFetchDeps {
  readonly core: StoreCoreBundle;
  readonly userId: string;
  readonly writeEpoch: MailWriteEpochTracker;
  readonly apiClient: OutpostApiClient;
  readonly backgroundApiClient: OutpostApiClient;
  readonly httpTransport?: AuthenticatedHttpTransport | null;
  /** Optional server-capability reader used for `mail_view_summaries` and `mail_html_inline_cid`. */
  readonly getCapabilities?: () => CapabilitySource;
  /** Optional observer for non-disk-full local cache write failures. */
  readonly onBackgroundError?: (error: unknown) => void;
}

export interface MailFetchBaseOptions extends StoreFetchWriteOptions {
  /** Selects interactive (`'foreground'`, default) or background (`'background'`) API client. */
  readonly client?: MailStoreApiClientMode;
  /** Optional SQLite queue priority override for cache writes. */
  readonly priority?: CacheOperationPriority;
  /** When `true`, skips network calls and serves directly from SQLite cache. */
  readonly isOffline?: boolean;
  /** Optional pre-captured fence token (defaults to capturing strictly before network I/O). */
  readonly fenceToken?: FenceToken;
  /** Optional pre-captured rebuild generation (defaults to capturing strictly before network I/O). */
  readonly expectedGeneration?: number;
  /** Optional server-capability override; defaults to `deps.getCapabilities?.()`. */
  readonly capabilities?: CapabilitySource;
}

export type MailMetadataFetchOptions = MailFetchBaseOptions;

export interface MailMetadataFetchResult<T> {
  readonly data: T;
  readonly latestSeq: string | null;
  readonly fromCache: boolean;
  readonly cacheWrite: MailStoreCacheWriteResult;
}

export interface FetchMailListPageOptions extends MailFetchBaseOptions {
  readonly selection: MailSelection;
  readonly grouping: boolean;
  readonly sort?: MailListSort;
  readonly cursor?: string | null;
  readonly loadedItemCount?: number;
  readonly limit?: number;
  readonly accounts?: readonly MailAccountResource[];
  readonly folders?: readonly MailFolderResource[];
  /**
   * When `true` (default), persists fetched summaries to Mail bulk tables and FTS5.
   * Confirmed HTTP `404` always clears view links or evicts/fences the folder regardless.
   */
  readonly persist?: boolean;
  /** Optional explicit override for `skipAuthoritativeEmptyViews`. */
  readonly skipAuthoritativeEmptyViews?: boolean;
  /** Optional bounded chunk size for SQLite bulk/FTS5 upserts. */
  readonly chunkSize?: number;
}

export interface FetchMailListPageResult {
  readonly page: MailListPageResult;
  readonly latestSeq: string | null;
  readonly fromCache: boolean;
  readonly cacheWrite: MailStoreCacheWriteResult;
  readonly rawConversations?: readonly MailConversationSummary[];
  readonly rawMessages?: readonly MailMessageSummary[];
}

export interface FetchMailConversationOptions extends MailFetchBaseOptions {
  readonly threadId: string;
  /** Also return messages whose only copies are in Trash or Spam. */
  readonly includeTrash?: boolean;
  /** Invoked when the Instance confirms HTTP `404` for this conversation. */
  readonly onNotFound?: () => void;
  /**
   * When `true` (default), writes the conversation and its messages back to SQLite.
   * Confirmed HTTP `404` always atomically evicts and fences regardless.
   */
  readonly persist?: boolean;
  /** Optional bounded chunk size for message upserts. */
  readonly chunkSize?: number;
}

export interface FetchMailConversationResult {
  readonly conversation: MailConversation | null;
  /**
   * When `includeTrash` was `false` and the normal request returned `404`,
   * `fetchConversation` checks `?include_trash=true` before evicting. If the
   * thread still exists exclusively in Trash/Spam, that payload is returned
   * here while `conversation` stays `null` and `notFound` stays `true`.
   */
  readonly trashConversation?: MailConversation | null;
  readonly latestSeq: string | null;
  readonly fromCache: boolean;
  readonly notFound: boolean;
  readonly status?: number;
  readonly appTooOld?: AppTooOldDetails;
  readonly cacheWrite: MailStoreCacheWriteResult;
}

export interface FetchMailMessageDetailOptions extends MailFetchBaseOptions {
  readonly messageId: string;
  /** Accepted for call-site parity with `fetchConversation` (endpoint returns by ID regardless). */
  readonly includeTrash?: boolean;
  /** Invoked when the Instance confirms HTTP `404` for this message. */
  readonly onNotFound?: () => void;
  /**
   * When `true` (default), writes the message detail back to SQLite.
   * Confirmed HTTP `404` always atomically evicts and fences regardless.
   */
  readonly persist?: boolean;
}

export interface FetchMailMessageDetailResult {
  readonly message: MailMessageDetail | null;
  readonly latestSeq: string | null;
  readonly fromCache: boolean;
  readonly notFound: boolean;
  readonly status?: number;
  readonly appTooOld?: AppTooOldDetails;
  readonly cacheWrite: MailStoreCacheWriteResult;
}

export interface FetchMailMessageHtmlOptions extends MailFetchBaseOptions {
  readonly messageId: string;
  /**
   * When `false` (default), fetches ADR-0034 safe blocked HTML (`load_remote=false`)
   * and persists strictly blocked documents on the `'mail'` lane.
   * When `true`, fetches with `load_remote=true` and strictly NEVER persists to
   * SQLite or `cache_values`.
   */
  readonly loadRemote?: boolean;
  /** Optional known parent IDs for parent-aware `'mail'` fencing on safe-HTML save. */
  readonly threadId?: string | null;
  readonly folderId?: string | null;
  readonly accountId?: string | null;
  /**
   * When `false`, skips SQLite persistence even when `loadRemote` is `false`
   * (default `true`; ignored when `loadRemote` is `true`, which is never persisted).
   */
  readonly persist?: boolean;
  /**
   * Optional per-call `inline_cid` override; defaults to
   * `hasCapability(capabilities, MOBILE_CAPABILITIES.MAIL_HTML_INLINE_CID)`.
   */
  readonly inlineCid?: boolean;
  /** Optional raw binary inline-image byte cap override (default 48 MiB). */
  readonly maxInlineImageBytes?: number;
}

export interface FetchMailMessageHtmlResult {
  readonly html: PreparedMailHtml | null;
  readonly latestSeq: string | null;
  readonly fromCache: boolean;
  readonly notFound: boolean;
  readonly hasUnresolvedInlineImages: boolean;
  readonly cacheWrite: MailStoreCacheWriteResult;
}

export interface MailFetchOperations {
  readonly fetchAccounts: (
    options?: MailMetadataFetchOptions,
  ) => Promise<MailMetadataFetchResult<readonly MailAccountResource[]>>;
  readonly fetchFolders: (
    options?: MailMetadataFetchOptions,
  ) => Promise<MailMetadataFetchResult<readonly MailFolderResource[]>>;
  readonly fetchViews: (
    options?: MailMetadataFetchOptions,
  ) => Promise<MailMetadataFetchResult<readonly MailViewResource[]>>;
  readonly fetchFollowUpCounts: (
    options?: MailMetadataFetchOptions,
  ) => Promise<MailMetadataFetchResult<MailFollowUpCounts>>;
  readonly fetchSnoozeCounts: (
    options?: MailMetadataFetchOptions,
  ) => Promise<MailMetadataFetchResult<MailSnoozeCounts>>;
  readonly fetchVips: (
    options?: MailMetadataFetchOptions,
  ) => Promise<MailMetadataFetchResult<MailVIPListResponse>>;
  readonly fetchFollowUps: (
    options?: MailMetadataFetchOptions,
  ) => Promise<MailMetadataFetchResult<MailFollowUpListResponse>>;
  readonly fetchDraftsView: (
    options?: MailMetadataFetchOptions,
  ) => Promise<MailMetadataFetchResult<MailDraftsViewPage>>;
  readonly fetchScheduled: (
    options?: MailMetadataFetchOptions,
  ) => Promise<MailMetadataFetchResult<MailScheduledPage>>;
  readonly fetchOutbox: (
    options?: MailMetadataFetchOptions,
  ) => Promise<MailMetadataFetchResult<readonly MailOutboxResource[]>>;

  readonly fetchListPage: (options: FetchMailListPageOptions) => Promise<FetchMailListPageResult>;
  readonly fetchConversation: (
    options: FetchMailConversationOptions,
  ) => Promise<FetchMailConversationResult>;
  readonly fetchMessageDetail: (
    options: FetchMailMessageDetailOptions,
  ) => Promise<FetchMailMessageDetailResult>;
  readonly fetchMessageHtml: (
    options: FetchMailMessageHtmlOptions,
  ) => Promise<FetchMailMessageHtmlResult>;
}

type PersistMailCacheWriteResult<T> =
  | { readonly kind: 'scheduled' }
  | { readonly kind: 'completed'; readonly outcome: StoreWriteOutcome<T> }
  | { readonly kind: 'error'; readonly error: unknown };

interface InternalWriteStepResult {
  readonly committed: boolean;
  readonly skipReason?: StoreWriteSkipReason;
  readonly writtenCount: number;
  readonly skippedFencedCount: number;
  readonly skippedStaleCount: number;
  readonly rejectedReason?: SaveMailSafeHtmlRejectReason | null;
  readonly location?: 'indexed' | 'legacy' | null;
}

// -----------------------------------------------------------------------------
// Shared HTTP, abort, view-reconcile key, and safe cache-write helpers
// -----------------------------------------------------------------------------

function isAbortError(error: unknown): boolean {
  if (!error || typeof error !== 'object') {
    return false;
  }
  return (error as { readonly name?: unknown }).name === 'AbortError';
}

function extractProblemDetail(error: unknown): {
  readonly detail: string | null;
  readonly code: string | null;
} {
  if (!error || typeof error !== 'object') {
    return { detail: null, code: null };
  }
  const record = error as Record<string, unknown>;
  const detail =
    (typeof record.detail === 'string' && record.detail.trim()) ||
    (typeof record.title === 'string' && record.title.trim()) ||
    null;
  return {
    detail,
    code: typeof record.code === 'string' ? record.code : null,
  };
}

async function extractMailAppTooOld(
  response: Response,
  errorBody: unknown,
): Promise<AppTooOldDetails | undefined> {
  if (response.status !== 426) {
    return undefined;
  }
  if (errorBody && typeof errorBody === 'object' && !Array.isArray(errorBody)) {
    const parsed = parseAppTooOld(errorBody as Record<string, unknown>);
    if (parsed.minMobileProtocolRevision !== undefined) {
      return parsed;
    }
  }
  const fromResponse = await parseAppTooOldResponse(response);
  return fromResponse.minMobileProtocolRevision !== undefined ? fromResponse : undefined;
}

async function toMailRequestError(
  result: { readonly error?: unknown; readonly response: Response },
  fallback: string,
): Promise<MailRequestError> {
  const { detail, code } = extractProblemDetail(result.error);
  const appTooOld = await extractMailAppTooOld(result.response, result.error);
  return new MailRequestError(
    result.response.status,
    detail ?? fallback,
    code ?? undefined,
    appTooOld,
  );
}

function extractLatestSeq(response: Response | undefined): string | null {
  const parsed = parseLatestSeq(response?.headers?.get(LATEST_SEQ_HEADER));
  return parsed !== undefined ? parsed.toString() : null;
}

function selectApiClient(
  deps: Pick<MailFetchDeps, 'apiClient' | 'backgroundApiClient'>,
  clientMode: MailStoreApiClientMode | undefined,
): OutpostApiClient {
  return clientMode === 'background' ? deps.backgroundApiClient : deps.apiClient;
}

function resolveWritePriority(
  options: MailFetchBaseOptions | undefined,
  defaultForegroundPriority: CacheOperationPriority = 'background',
): CacheOperationPriority {
  if (options?.priority) {
    return options.priority;
  }
  if (options?.client === 'background') {
    return 'background';
  }
  return defaultForegroundPriority;
}

function resolveCapabilities(
  deps: Pick<MailFetchDeps, 'getCapabilities'>,
  options: MailFetchBaseOptions | undefined,
): CapabilitySource {
  return options?.capabilities !== undefined ? options.capabilities : deps.getCapabilities?.();
}

function normalizePositiveInt(raw: number | undefined, fallback: number): number {
  if (raw === undefined || !Number.isFinite(raw)) {
    return fallback;
  }
  return Math.max(1, Math.floor(raw));
}

function makeEmptyCacheWrite(
  status: MailStoreCacheWriteStatus,
  skipReason?: StoreWriteSkipReason,
): MailStoreCacheWriteResult {
  return {
    status,
    committed: status === 'committed',
    ...(skipReason ? { skipReason } : {}),
    writtenCount: 0,
    skippedFencedCount: 0,
    skippedStaleCount: 0,
  };
}

function toCacheWriteResult(
  persisted: PersistMailCacheWriteResult<InternalWriteStepResult>,
): MailStoreCacheWriteResult {
  if (persisted.kind === 'scheduled') {
    return makeEmptyCacheWrite('scheduled');
  }
  if (persisted.kind === 'error') {
    return makeEmptyCacheWrite('failed');
  }
  if (!persisted.outcome.ok) {
    return makeEmptyCacheWrite('skipped', persisted.outcome.reason);
  }
  const step = persisted.outcome.value;
  return {
    status: step.skipReason ? 'skipped' : step.committed ? 'committed' : 'skipped',
    committed: step.committed,
    ...(step.skipReason ? { skipReason: step.skipReason } : {}),
    writtenCount: step.writtenCount,
    skippedFencedCount: step.skippedFencedCount,
    skippedStaleCount: step.skippedStaleCount,
    ...(step.rejectedReason !== undefined ? { rejectedReason: step.rejectedReason } : {}),
    ...(step.location !== undefined ? { location: step.location } : {}),
  };
}

function mailViewDeletedEpochKey(viewId: string): string {
  return `mail:view:deleted:${viewId}`;
}

function mailViewListSuccessKey(viewId: string): string {
  return `mail:list:view:${viewId}`;
}

function mailFolderListSuccessKey(folderId: string): string {
  return `mail:list:folder:${folderId}`;
}

function invokeOnNotFoundSafely(
  onNotFound: (() => void) | undefined,
  onBackgroundError: ((error: unknown) => void) | undefined,
): void {
  if (!onNotFound) {
    return;
  }
  try {
    onNotFound();
  } catch (error) {
    onBackgroundError?.(error);
  }
}

function isTransientInlineImageStatus(status: number): boolean {
  return status >= 500 || status === 408 || status === 429;
}

function isMessageHtmlEndpointUrl(rawUrl: string, messageId: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    const expectedPath = `/api/v1/mail/messages/${encodeURIComponent(messageId)}/html`;
    return parsed.pathname === expectedPath;
  } catch {
    return false;
  }
}

/**
 * Schedules or awaits a Mail local cache write on `StoreWriteQueue`'s `'mail'`
 * lane while containing non-disk-full SQLite errors so valid server responses
 * are never rejected by transient local cache write failures.
 */
async function persistMailCacheWriteSafely<T>(
  deps: Pick<MailFetchDeps, 'core' | 'onBackgroundError'>,
  background: boolean | undefined,
  task: (scope: StoreWriteLaneScope) => Promise<T>,
  opOptions: StoreWriteBaseOptions,
): Promise<PersistMailCacheWriteResult<T>> {
  const { queue } = deps.core;
  if (background) {
    queue.schedule(MAIL_WRITE_LANE, task, opOptions);
    return { kind: 'scheduled' };
  }
  try {
    const outcome = await queue.enqueue(MAIL_WRITE_LANE, task, opOptions);
    return { kind: 'completed', outcome };
  } catch (error) {
    deps.onBackgroundError?.(error);
    return { kind: 'error', error };
  }
}

// -----------------------------------------------------------------------------
// 1. All 10 `mail:cached:*` metadata fetchers
// -----------------------------------------------------------------------------

interface MetadataFetchSpec<T> {
  readonly cacheKey: string;
  readonly fallbackLabel: string;
  readonly emptyDefault: () => T;
  readonly readCached: () => Promise<T | null>;
  readonly request: (
    apiClient: OutpostApiClient,
    signal: AbortSignal | undefined,
  ) => Promise<{
    readonly response: Response;
    readonly data: T | undefined;
    readonly error?: unknown;
  }>;
}

async function fetchMailMetadata<T>(
  deps: MailFetchDeps,
  spec: MetadataFetchSpec<T>,
  options?: MailMetadataFetchOptions,
): Promise<MailMetadataFetchResult<T>> {
  if (options?.isOffline) {
    const cached = await spec.readCached().catch(() => null);
    return {
      data: cached ?? spec.emptyDefault(),
      latestSeq: null,
      fromCache: true,
      cacheWrite: makeEmptyCacheWrite('none'),
    };
  }

  const { queue, fences } = deps.core;
  const expectedGeneration = options?.expectedGeneration ?? queue.captureGeneration();
  const writeToken = options?.fenceToken ?? fences.captureFetchToken();
  const apiClient = selectApiClient(deps, options?.client);

  let response: Response;
  let data: T | undefined;
  let errorPayload: unknown;

  try {
    const result = await spec.request(apiClient, options?.signal);
    response = result.response;
    data = result.data;
    errorPayload = result.error;
  } catch (error) {
    if (isAbortError(error) || options?.signal?.aborted) {
      throw error;
    }
    const cached = await spec.readCached().catch(() => null);
    if (cached !== null) {
      return {
        data: cached,
        latestSeq: null,
        fromCache: true,
        cacheWrite: makeEmptyCacheWrite('none'),
      };
    }
    throw error;
  }

  if (!response.ok || data === undefined) {
    if (response.status >= 500) {
      const cached = await spec.readCached().catch(() => null);
      if (cached !== null) {
        return {
          data: cached,
          latestSeq: null,
          fromCache: true,
          cacheWrite: makeEmptyCacheWrite('none'),
        };
      }
    }
    throw await toMailRequestError(
      { response, error: errorPayload },
      `Could not load ${spec.fallbackLabel} (${response.status}).`,
    );
  }

  const latestSeq = extractLatestSeq(response);
  const now = options?.now ?? new Date().toISOString();
  const payload = data;

  const persisted = await persistMailCacheWriteSafely<InternalWriteStepResult>(
    deps,
    options?.backgroundCacheWrite,
    async (scope) => {
      const txOutcome = await scope.runTransaction((tx) =>
        writeMailMetadataValueTx(tx, spec.cacheKey, payload, {
          writeEpoch: deps.writeEpoch,
          writeToken,
          now,
        }),
      );

      if (!txOutcome.ok) {
        return {
          committed: false,
          skipReason: txOutcome.reason,
          writtenCount: 0,
          skippedFencedCount: 0,
          skippedStaleCount: 0,
        };
      }

      if (txOutcome.value.skippedStale) {
        return {
          committed: false,
          writtenCount: 0,
          skippedFencedCount: 0,
          skippedStaleCount: 1,
        };
      }

      if (txOutcome.value.written) {
        deps.writeEpoch.recordMetadataCommitted(spec.cacheKey, writeToken);
      }

      return {
        committed: txOutcome.value.written,
        writtenCount: txOutcome.value.written ? 1 : 0,
        skippedFencedCount: 0,
        skippedStaleCount: 0,
      };
    },
    {
      expectedGeneration,
      priority: resolveWritePriority(options, 'background'),
      signal: options?.signal,
      diskFullGuard: options?.diskFullGuard,
    },
  );

  return {
    data: payload,
    latestSeq,
    fromCache: false,
    cacheWrite: toCacheWriteResult(persisted),
  };
}

export function fetchMailAccounts(
  deps: MailFetchDeps,
  options?: MailMetadataFetchOptions,
): Promise<MailMetadataFetchResult<readonly MailAccountResource[]>> {
  return fetchMailMetadata<readonly MailAccountResource[]>(
    deps,
    {
      cacheKey: MAIL_CACHED_ACCOUNTS_KEY,
      fallbackLabel: 'mail accounts',
      emptyDefault: () => [],
      readCached: () => readCachedMailAccounts(deps.core.cache),
      request: async (apiClient, signal) => {
        const res = await apiClient.GET('/api/v1/mail/accounts', { signal });
        return {
          response: res.response,
          data: res.data ? (res.data.items ?? []) : undefined,
          error: res.error,
        };
      },
    },
    options,
  );
}

export function fetchMailFolders(
  deps: MailFetchDeps,
  options?: MailMetadataFetchOptions,
): Promise<MailMetadataFetchResult<readonly MailFolderResource[]>> {
  return fetchMailMetadata<readonly MailFolderResource[]>(
    deps,
    {
      cacheKey: MAIL_CACHED_FOLDERS_KEY,
      fallbackLabel: 'mail folders',
      emptyDefault: () => [],
      readCached: () => readCachedMailFolders(deps.core.cache),
      request: async (apiClient, signal) => {
        const res = await apiClient.GET('/api/v1/mail/folders', { signal });
        return {
          response: res.response,
          data: res.data ? (res.data.items ?? []) : undefined,
          error: res.error,
        };
      },
    },
    options,
  );
}

export function fetchMailViews(
  deps: MailFetchDeps,
  options?: MailMetadataFetchOptions,
): Promise<MailMetadataFetchResult<readonly MailViewResource[]>> {
  return fetchMailMetadata<readonly MailViewResource[]>(
    deps,
    {
      cacheKey: MAIL_CACHED_VIEWS_KEY,
      fallbackLabel: 'mail views',
      emptyDefault: () => [],
      readCached: () => readCachedMailViews(deps.core.cache),
      request: async (apiClient, signal) => {
        const res = await apiClient.GET('/api/v1/mail/views', { signal });
        return {
          response: res.response,
          data: res.data ? (res.data.items ?? []) : undefined,
          error: res.error,
        };
      },
    },
    options,
  );
}

export function fetchMailFollowUpCounts(
  deps: MailFetchDeps,
  options?: MailMetadataFetchOptions,
): Promise<MailMetadataFetchResult<MailFollowUpCounts>> {
  return fetchMailMetadata<MailFollowUpCounts>(
    deps,
    {
      cacheKey: MAIL_CACHED_FOLLOW_UP_COUNTS_KEY,
      fallbackLabel: 'follow-up counts',
      emptyDefault: () => ({ due_count: 0, waiting_count: 0 }),
      readCached: () => readCachedMailFollowUpCounts(deps.core.cache),
      request: async (apiClient, signal) => {
        const res = await apiClient.GET('/api/v1/mail/follow-ups/counts', { signal });
        return { response: res.response, data: res.data, error: res.error };
      },
    },
    options,
  );
}

export function fetchMailSnoozeCounts(
  deps: MailFetchDeps,
  options?: MailMetadataFetchOptions,
): Promise<MailMetadataFetchResult<MailSnoozeCounts>> {
  return fetchMailMetadata<MailSnoozeCounts>(
    deps,
    {
      cacheKey: MAIL_CACHED_SNOOZE_COUNTS_KEY,
      fallbackLabel: 'snooze counts',
      emptyDefault: () => ({ conversation_count: 0, message_count: 0 }),
      readCached: () => readCachedMailSnoozeCounts(deps.core.cache),
      request: async (apiClient, signal) => {
        const res = await apiClient.GET('/api/v1/mail/snoozes/counts', { signal });
        return { response: res.response, data: res.data, error: res.error };
      },
    },
    options,
  );
}

export function fetchMailVips(
  deps: MailFetchDeps,
  options?: MailMetadataFetchOptions,
): Promise<MailMetadataFetchResult<MailVIPListResponse>> {
  return fetchMailMetadata<MailVIPListResponse>(
    deps,
    {
      cacheKey: MAIL_CACHED_VIPS_KEY,
      fallbackLabel: 'mail VIPs',
      emptyDefault: () => ({ items: [], resolved_emails: [] }),
      readCached: () => readCachedMailVips(deps.core.cache),
      request: async (apiClient, signal) => {
        const res = await apiClient.GET('/api/v1/mail/vips', { signal });
        return { response: res.response, data: res.data, error: res.error };
      },
    },
    options,
  );
}

export function fetchMailFollowUps(
  deps: MailFetchDeps,
  options?: MailMetadataFetchOptions,
): Promise<MailMetadataFetchResult<MailFollowUpListResponse>> {
  return fetchMailMetadata<MailFollowUpListResponse>(
    deps,
    {
      cacheKey: MAIL_CACHED_FOLLOW_UPS_KEY,
      fallbackLabel: 'follow-ups',
      emptyDefault: () => ({ due: [], waiting: [], due_count: 0, waiting_count: 0 }),
      readCached: () => readCachedMailFollowUps(deps.core.cache),
      request: async (apiClient, signal) => {
        const res = await apiClient.GET('/api/v1/mail/follow-ups', { signal });
        return { response: res.response, data: res.data, error: res.error };
      },
    },
    options,
  );
}

export function fetchMailDraftsView(
  deps: MailFetchDeps,
  options?: MailMetadataFetchOptions,
): Promise<MailMetadataFetchResult<MailDraftsViewPage>> {
  return fetchMailMetadata<MailDraftsViewPage>(
    deps,
    {
      cacheKey: MAIL_CACHED_DRAFTS_VIEW_KEY,
      fallbackLabel: 'drafts',
      emptyDefault: () => ({ items: [], has_more: false, next_cursor: null, total_count: 0 }),
      readCached: () => readCachedMailDraftsView(deps.core.cache),
      request: async (apiClient, signal) => {
        const res = await apiClient.GET('/api/v1/mail/drafts/view', { signal });
        return { response: res.response, data: res.data, error: res.error };
      },
    },
    options,
  );
}

export function fetchMailScheduled(
  deps: MailFetchDeps,
  options?: MailMetadataFetchOptions,
): Promise<MailMetadataFetchResult<MailScheduledPage>> {
  return fetchMailMetadata<MailScheduledPage>(
    deps,
    {
      cacheKey: MAIL_CACHED_SCHEDULED_KEY,
      fallbackLabel: 'scheduled mail',
      emptyDefault: () => ({ items: [], has_more: false, next_cursor: null, total_count: 0 }),
      readCached: () => readCachedMailScheduled(deps.core.cache),
      request: async (apiClient, signal) => {
        const res = await apiClient.GET('/api/v1/mail/scheduled', { signal });
        return { response: res.response, data: res.data, error: res.error };
      },
    },
    options,
  );
}

export function fetchMailOutbox(
  deps: MailFetchDeps,
  options?: MailMetadataFetchOptions,
): Promise<MailMetadataFetchResult<readonly MailOutboxResource[]>> {
  return fetchMailMetadata<readonly MailOutboxResource[]>(
    deps,
    {
      cacheKey: MAIL_CACHED_OUTBOX_KEY,
      fallbackLabel: 'mail outbox',
      emptyDefault: () => [],
      readCached: () => readCachedMailOutbox(deps.core.cache),
      request: async (apiClient, signal) => {
        const res = await apiClient.GET('/api/v1/mail/outbox', { signal });
        return {
          response: res.response,
          data: res.data ? (res.data.items ?? []) : undefined,
          error: res.error,
        };
      },
    },
    options,
  );
}

// -----------------------------------------------------------------------------
// 2. fetchListPage (all 4 grouped/flat standard & Mail View branches)
// -----------------------------------------------------------------------------

function resolveListViewMembership(
  rawViews: readonly string[] | null | undefined,
  activeViewId: string,
  hasMailViewSummaries: boolean,
  skipAuthoritativeEmptyViews: boolean,
): { readonly viewIds?: readonly string[]; readonly mergeViewIds?: boolean } {
  const hasSummaryViews = Array.isArray(rawViews);
  if (activeViewId) {
    if (hasSummaryViews) {
      return {
        viewIds: Array.from(new Set([activeViewId, ...rawViews])),
        mergeViewIds: false,
      };
    }
    return { viewIds: [activeViewId], mergeViewIds: true };
  }
  if (hasSummaryViews) {
    return { viewIds: rawViews, mergeViewIds: false };
  }
  if (hasMailViewSummaries && !skipAuthoritativeEmptyViews) {
    return { viewIds: [], mergeViewIds: false };
  }
  return {};
}

function buildConversationSummaryUpserts(
  conversations: readonly MailConversationSummary[],
  folderId: string,
  activeViewId: string,
  hasMailViewSummaries: boolean,
  skipAuthoritativeEmptyViews: boolean,
): MailCachedConversationInput[] {
  return conversations.map((conv) => {
    const effective = resolveEffectiveMailLatestAt(conv.latest_at, conv.sort_at);
    const viewsMeta = resolveListViewMembership(
      conv.views,
      activeViewId,
      hasMailViewSummaries,
      skipAuthoritativeEmptyViews,
    );
    return {
      threadId: conv.id,
      accountId: conv.account_id,
      primaryFolderId: folderId || undefined,
      folderIds: folderId ? [folderId] : undefined,
      mergeFolderIds: true,
      ...viewsMeta,
      subject: conv.subject || '',
      latestAt: effective.iso,
      latestAtMs: effective.ms,
      isRead: conv.is_read,
      isFlagged: conv.is_flagged,
      summary: conv,
    };
  });
}

function buildMessageSummaryUpserts(
  messages: readonly MailMessageSummary[],
  folderId: string,
  activeViewId: string,
  hasMailViewSummaries: boolean,
  skipAuthoritativeEmptyViews: boolean,
): MailCachedMessageInput[] {
  return messages.map((msg) => {
    const effective = resolveEffectiveMailLatestAt(msg.received_at, msg.sort_at);
    const viewsMeta = resolveListViewMembership(
      msg.views,
      activeViewId,
      hasMailViewSummaries,
      skipAuthoritativeEmptyViews,
    );
    return {
      messageId: msg.id,
      threadId: msg.thread_id,
      accountId: msg.account_id,
      folderId: msg.folder_id || folderId,
      dateIso: effective.iso,
      dateMs: effective.ms,
      isRead: msg.is_read,
      isFlagged: msg.is_flagged,
      ...viewsMeta,
      summary: msg,
    };
  });
}

function stripActiveViewFromChunk<
  T extends { readonly viewIds?: readonly string[]; readonly mergeViewIds?: boolean },
>(chunk: readonly T[], activeViewId: string): T[] {
  return chunk.map((item) => {
    if (item.viewIds === undefined) {
      return item;
    }
    const filtered = item.viewIds.filter((id) => id !== activeViewId);
    if (item.mergeViewIds) {
      if (filtered.length === 0) {
        const rest = { ...item };
        delete (rest as { viewIds?: readonly string[] }).viewIds;
        delete (rest as { mergeViewIds?: boolean }).mergeViewIds;
        return rest;
      }
      return { ...item, viewIds: filtered };
    }
    return { ...item, viewIds: filtered };
  });
}

async function clearMailViewLinksOn404(
  deps: MailFetchDeps,
  viewId: string,
  writeToken: FenceToken,
  expectedGeneration: number,
  options: MailFetchBaseOptions,
): Promise<void> {
  const convKey = mailConversationViewReconcileEpochKey(viewId);
  const msgKey = mailMessageViewReconcileEpochKey(viewId);
  const deletedKey = mailViewDeletedEpochKey(viewId);
  const successKey = mailViewListSuccessKey(viewId);

  await persistMailCacheWriteSafely(
    deps,
    false,
    async (scope) => {
      const outcome = await scope.runTransaction(async (tx) => {
        if (deps.writeEpoch.isMetadataStale(successKey, writeToken)) {
          return { skippedStale: true };
        }
        // View 404 means the Mail View itself no longer exists in either mode:
        // clear both conversation & message link tables without per-item stale filtering.
        await reconcileMailConversationViewLinksTx(tx, viewId, [], { minLatestAtMs: null });
        await reconcileMailMessageViewLinksTx(tx, viewId, [], { minDateMs: null });
        return { skippedStale: false };
      });
      if (outcome.ok && !outcome.value.skippedStale) {
        deps.writeEpoch.recordMetadataCommitted(convKey, writeToken);
        deps.writeEpoch.recordMetadataCommitted(msgKey, writeToken);
        deps.writeEpoch.recordMetadataCommitted(deletedKey, writeToken);
      }
    },
    {
      expectedGeneration,
      priority: resolveWritePriority(options, 'normal'),
      diskFullGuard: options.diskFullGuard,
    },
  );
}

async function evictMailFolderOn404(
  deps: MailFetchDeps,
  folderId: string,
  writeToken: FenceToken,
  expectedGeneration: number,
  options: MailFetchBaseOptions,
): Promise<void> {
  const listSuccessKey = mailFolderListSuccessKey(folderId);
  if (
    deps.writeEpoch.isFolderStale(folderId, writeToken) ||
    deps.writeEpoch.isMetadataStale(listSuccessKey, writeToken)
  ) {
    return;
  }
  const fenceEpoch = deps.core.fences.fenceId('mail', folderId);
  await persistMailCacheWriteSafely(
    deps,
    false,
    async (scope) => {
      const outcome = await scope.runTransaction(
        async (tx) => {
          if (
            deps.writeEpoch.isFolderStale(folderId, fenceEpoch) ||
            deps.writeEpoch.isMetadataStale(listSuccessKey, writeToken)
          ) {
            return { evicted: false };
          }
          await evictMailByFolderTx(tx, deps.userId, folderId, {
            clearSearch: true,
            clearRecents: true,
          });
          return { evicted: true };
        },
        { useFtsLane: true },
      );
      if (outcome.ok && outcome.value.evicted) {
        deps.writeEpoch.recordFolderCommitted(folderId, fenceEpoch);
      }
    },
    {
      expectedGeneration,
      priority: resolveWritePriority(options, 'normal'),
      diskFullGuard: options.diskFullGuard,
    },
  );
}

async function runMailListPersistenceInScope(
  deps: MailFetchDeps,
  scope: StoreWriteLaneScope,
  input:
    | {
        readonly mode: 'grouped';
        readonly conversations: readonly MailConversationSummary[];
        readonly folderId: string;
        readonly viewId: string;
        readonly isFirstPage: boolean;
        readonly reconcileViewLinks: boolean;
        readonly minReconcileMs: number | null;
        readonly hasMailViewSummaries: boolean;
        readonly skipAuthoritativeEmptyViews: boolean;
      }
    | {
        readonly mode: 'flat';
        readonly messages: readonly MailMessageSummary[];
        readonly folderId: string;
        readonly viewId: string;
        readonly isFirstPage: boolean;
        readonly reconcileViewLinks: boolean;
        readonly minReconcileMs: number | null;
        readonly hasMailViewSummaries: boolean;
        readonly skipAuthoritativeEmptyViews: boolean;
      },
  writeParams: {
    readonly writeToken: FenceToken;
    readonly cachedAt: string;
    readonly bulkChunkSize: number;
    readonly ftsChunkSize: number;
  },
): Promise<InternalWriteStepResult> {
  const { writeToken, cachedAt, bulkChunkSize, ftsChunkSize } = writeParams;
  let writtenCount = 0;
  let skippedFencedCount = 0;
  let skippedStaleCount = 0;
  let didCommitAnyStep = false;

  const isActiveViewStaleForWrite = (reconcileEpochKey: string): boolean => {
    if (!input.viewId) {
      return false;
    }
    if (deps.writeEpoch.isMetadataStale(mailViewDeletedEpochKey(input.viewId), writeToken)) {
      return true;
    }
    return input.isFirstPage && deps.writeEpoch.isMetadataStale(reconcileEpochKey, writeToken);
  };

  if (input.mode === 'grouped') {
    const viewReconcileKey = input.viewId
      ? mailConversationViewReconcileEpochKey(input.viewId)
      : '';
    if (input.conversations.length > 0) {
      const bulkItems = buildConversationSummaryUpserts(
        input.conversations,
        input.folderId,
        input.viewId,
        input.hasMailViewSummaries,
        input.skipAuthoritativeEmptyViews,
      );
      let pendingBulk: UpsertMailConversationsTxResult | null = null;
      const bulkRes = await scope.runChunked({
        chunkSize: bulkChunkSize,
        items: bulkItems,
        writeChunk: async (tx, chunk) => {
          pendingBulk = null;
          const effectiveChunk =
            input.viewId && isActiveViewStaleForWrite(viewReconcileKey)
              ? stripActiveViewFromChunk(chunk, input.viewId)
              : chunk;
          pendingBulk = await upsertMailConversationsTx(tx, effectiveChunk, {
            fences: deps.core.fences,
            writeEpoch: deps.writeEpoch,
            writeToken,
            cachedAt,
          });
        },
        onChunkCommitted: () => {
          const committed = pendingBulk;
          pendingBulk = null;
          if (!committed) {
            return;
          }
          writtenCount += committed.writtenCount;
          skippedFencedCount += committed.skippedFencedCount;
          skippedStaleCount += committed.skippedStaleCount;
          if (committed.committedThreadIds.length > 0) {
            didCommitAnyStep = true;
            deps.writeEpoch.recordThreadsCommitted(committed.committedThreadIds, writeToken);
            deps.core.fences.supersedeEntities(
              'mail',
              committed.committedThreadIds.map((id) => ({ id })),
              writeToken,
            );
          }
        },
      });
      if (!bulkRes.ok) {
        return {
          committed: didCommitAnyStep || writtenCount > 0,
          skipReason: bulkRes.stoppedReason ?? undefined,
          writtenCount,
          skippedFencedCount,
          skippedStaleCount,
        };
      }

      const searchItems = mapMailConversationsToSearchItems(
        input.conversations,
        input.viewId ? '' : input.folderId,
      );
      let pendingSearch: MailSearchUpsertTxResult | null = null;
      const ftsRes = await scope.runChunked({
        useFtsLane: true,
        chunkSize: ftsChunkSize,
        items: searchItems,
        writeChunk: async (tx, chunk) => {
          pendingSearch = null;
          pendingSearch = await upsertMailSearchItemsTx(tx, chunk, {
            fences: deps.core.fences,
            writeEpoch: deps.writeEpoch,
            writeToken,
            indexedAt: cachedAt,
            enforceRetentionCap: true,
          });
        },
        onChunkCommitted: () => {
          const committed = pendingSearch;
          pendingSearch = null;
          if (committed && committed.committedMessageIds.length > 0) {
            recordMailSearchItemsCommitted(
              deps.writeEpoch,
              committed.committedMessageIds,
              writeToken,
            );
          }
        },
      });
      if (!ftsRes.ok) {
        return {
          committed: didCommitAnyStep || writtenCount > 0,
          skipReason: ftsRes.stoppedReason ?? undefined,
          writtenCount,
          skippedFencedCount,
          skippedStaleCount,
        };
      }
    }

    if (input.viewId && input.reconcileViewLinks) {
      const reconcileOutcome = await scope.runTransaction(async (tx) => {
        if (
          deps.writeEpoch.isMetadataStale(viewReconcileKey, writeToken) ||
          deps.writeEpoch.isMetadataStale(mailViewDeletedEpochKey(input.viewId), writeToken)
        ) {
          return { skippedStale: true };
        }
        await reconcileMailConversationViewLinksTx(
          tx,
          input.viewId,
          input.conversations.map((c) => c.id),
          {
            minLatestAtMs: input.minReconcileMs,
            writeEpoch: deps.writeEpoch,
            writeToken,
          },
        );
        return { skippedStale: false };
      });
      if (!reconcileOutcome.ok) {
        return {
          committed: didCommitAnyStep || writtenCount > 0,
          skipReason: reconcileOutcome.reason,
          writtenCount,
          skippedFencedCount,
          skippedStaleCount,
        };
      }
      if (!reconcileOutcome.value.skippedStale) {
        deps.writeEpoch.recordMetadataCommitted(viewReconcileKey, writeToken);
        didCommitAnyStep = true;
      }
    }
  } else {
    const viewReconcileKey = input.viewId ? mailMessageViewReconcileEpochKey(input.viewId) : '';
    if (input.messages.length > 0) {
      const bulkItems = buildMessageSummaryUpserts(
        input.messages,
        input.folderId,
        input.viewId,
        input.hasMailViewSummaries,
        input.skipAuthoritativeEmptyViews,
      );
      let pendingBulk: UpsertMailMessagesTxResult | null = null;
      const bulkRes = await scope.runChunked({
        chunkSize: bulkChunkSize,
        items: bulkItems,
        writeChunk: async (tx, chunk) => {
          pendingBulk = null;
          const effectiveChunk =
            input.viewId && isActiveViewStaleForWrite(viewReconcileKey)
              ? stripActiveViewFromChunk(chunk, input.viewId)
              : chunk;
          pendingBulk = await upsertMailMessagesTx(tx, effectiveChunk, {
            userId: deps.userId,
            fences: deps.core.fences,
            writeEpoch: deps.writeEpoch,
            writeToken,
            cachedAt,
          });
        },
        onChunkCommitted: () => {
          const committed = pendingBulk;
          pendingBulk = null;
          if (!committed) {
            return;
          }
          writtenCount += committed.writtenCount;
          skippedFencedCount += committed.skippedFencedCount;
          skippedStaleCount += committed.skippedStaleCount;
          if (committed.committedMessageIds.length > 0) {
            didCommitAnyStep = true;
            deps.writeEpoch.recordMessagesCommitted(committed.committedMessageIds, writeToken);
            deps.core.fences.supersedeEntities(
              'mail',
              committed.committedMessageIds.map((id) => ({ id })),
              writeToken,
            );
          }
          if (committed.committedSafeHtmlIds.length > 0) {
            deps.writeEpoch.recordSafeHtmlsCommitted(committed.committedSafeHtmlIds, writeToken);
          }
        },
      });
      if (!bulkRes.ok) {
        return {
          committed: didCommitAnyStep || writtenCount > 0,
          skipReason: bulkRes.stoppedReason ?? undefined,
          writtenCount,
          skippedFencedCount,
          skippedStaleCount,
        };
      }

      const searchItems = mapMailMessagesToSearchItems(input.messages);
      let pendingSearch: MailSearchUpsertTxResult | null = null;
      const ftsRes = await scope.runChunked({
        useFtsLane: true,
        chunkSize: ftsChunkSize,
        items: searchItems,
        writeChunk: async (tx, chunk) => {
          pendingSearch = null;
          pendingSearch = await upsertMailSearchItemsTx(tx, chunk, {
            fences: deps.core.fences,
            writeEpoch: deps.writeEpoch,
            writeToken,
            indexedAt: cachedAt,
            enforceRetentionCap: true,
          });
        },
        onChunkCommitted: () => {
          const committed = pendingSearch;
          pendingSearch = null;
          if (committed && committed.committedMessageIds.length > 0) {
            recordMailSearchItemsCommitted(
              deps.writeEpoch,
              committed.committedMessageIds,
              writeToken,
            );
          }
        },
      });
      if (!ftsRes.ok) {
        return {
          committed: didCommitAnyStep || writtenCount > 0,
          skipReason: ftsRes.stoppedReason ?? undefined,
          writtenCount,
          skippedFencedCount,
          skippedStaleCount,
        };
      }
    }

    if (input.viewId && input.reconcileViewLinks) {
      const reconcileOutcome = await scope.runTransaction(async (tx) => {
        if (
          deps.writeEpoch.isMetadataStale(viewReconcileKey, writeToken) ||
          deps.writeEpoch.isMetadataStale(mailViewDeletedEpochKey(input.viewId), writeToken)
        ) {
          return { skippedStale: true };
        }
        await reconcileMailMessageViewLinksTx(
          tx,
          input.viewId,
          input.messages.map((m) => m.id),
          {
            minDateMs: input.minReconcileMs,
            writeEpoch: deps.writeEpoch,
            writeToken,
          },
        );
        return { skippedStale: false };
      });
      if (!reconcileOutcome.ok) {
        return {
          committed: didCommitAnyStep || writtenCount > 0,
          skipReason: reconcileOutcome.reason,
          writtenCount,
          skippedFencedCount,
          skippedStaleCount,
        };
      }
      if (!reconcileOutcome.value.skippedStale) {
        deps.writeEpoch.recordMetadataCommitted(viewReconcileKey, writeToken);
        didCommitAnyStep = true;
      }
    }
  }

  return {
    committed: didCommitAnyStep,
    writtenCount,
    skippedFencedCount,
    skippedStaleCount,
  };
}

export async function fetchMailListPage(
  deps: MailFetchDeps,
  options: FetchMailListPageOptions,
): Promise<FetchMailListPageResult> {
  const {
    selection,
    grouping,
    sort = 'default',
    cursor,
    loadedItemCount,
    accounts,
    folders,
  } = options;
  const limit = normalizePositiveInt(options.limit, DEFAULT_MAIL_FETCH_LIST_LIMIT);

  const readOfflineFallback = (): Promise<MailListPageResult> =>
    readMailListPage(deps.core.cache, {
      selection,
      grouping,
      sort,
      cursor: cursor ?? undefined,
      loadedItemCount,
      limit,
      accounts,
      folders,
    });

  if (options.isOffline) {
    const page = await readOfflineFallback();
    return {
      page,
      latestSeq: null,
      fromCache: true,
      cacheWrite: makeEmptyCacheWrite('none'),
    };
  }

  const { queue, fences } = deps.core;
  const expectedGeneration = options.expectedGeneration ?? queue.captureGeneration();
  const writeToken = options.fenceToken ?? fences.captureFetchToken();
  const apiClient = selectApiClient(deps, options.client);
  const effectiveCapabilities = resolveCapabilities(deps, options);
  const hasMailViewSummaries = hasCapability(
    effectiveCapabilities,
    MOBILE_CAPABILITIES.MAIL_VIEW_SUMMARIES,
  );
  const folderId = selection.kind === 'folder' ? selection.id : '';
  const folderRole = resolveFolderRole(selection, folders ?? []);
  const skipAuthoritativeEmptyViews =
    options.skipAuthoritativeEmptyViews ??
    ((selection.kind === 'unified' && selection.id === 'drafts') ||
      (selection.kind === 'folder' && !folderRole) ||
      folderRole === 'drafts' ||
      folderRole === 'trash' ||
      folderRole === 'spam');

  // Never send a device-local `cache:*` offset marker to the live Instance.
  const rawCursor = cursor?.trim() ?? '';
  const serverCursor = rawCursor && !isCacheMailCursor(rawCursor) ? rawCursor : undefined;

  const priority = resolveWritePriority(options, 'background');
  const now = options.now ?? new Date().toISOString();
  const bulkChunkSize = normalizePositiveInt(options.chunkSize, DEFAULT_MAIL_WRITE_CHUNK_SIZE);
  const ftsChunkSize = normalizePositiveInt(options.chunkSize, DEFAULT_FTS_WRITE_CHUNK_SIZE);

  try {
    if (selection.kind === 'mail_view') {
      if (grouping) {
        const res = await apiClient.GET('/api/v1/mail/views/{id}/conversations', {
          params: {
            path: { id: selection.id },
            query: {
              ...(serverCursor ? { cursor: serverCursor } : {}),
              limit,
            },
          },
          signal: options.signal,
        });

        if (!res.response.ok || !res.data) {
          if (res.response.status === 404) {
            await clearMailViewLinksOn404(
              deps,
              selection.id,
              writeToken,
              expectedGeneration,
              options,
            );
          } else if (res.response.status >= 500) {
            const cachedPage = await readOfflineFallback().catch(() => null);
            if (cachedPage && cachedPage.items.length > 0) {
              return {
                page: cachedPage,
                latestSeq: null,
                fromCache: true,
                cacheWrite: makeEmptyCacheWrite('none'),
              };
            }
          }
          throw await toMailRequestError(res, `Could not load Mail View (${res.response.status}).`);
        }

        deps.writeEpoch.recordMetadataCommitted(mailViewListSuccessKey(selection.id), writeToken);
        const latestSeq = extractLatestSeq(res.response);
        const raw = res.data.items ?? [];
        const hasMore = Boolean(res.data.has_more);
        const minLatestAtMs = hasMore ? computeMinNonPinnedTimestampMs(raw) : null;
        const shouldReconcile = !serverCursor && (!hasMore || minLatestAtMs !== null);

        let cacheWrite = makeEmptyCacheWrite('none');
        if (options.persist !== false && (raw.length > 0 || shouldReconcile)) {
          const persisted = await persistMailCacheWriteSafely<InternalWriteStepResult>(
            deps,
            options.backgroundCacheWrite,
            (scope) =>
              runMailListPersistenceInScope(
                deps,
                scope,
                {
                  mode: 'grouped',
                  conversations: raw,
                  folderId: '',
                  viewId: selection.id,
                  isFirstPage: !serverCursor,
                  reconcileViewLinks: shouldReconcile,
                  minReconcileMs: minLatestAtMs,
                  hasMailViewSummaries,
                  skipAuthoritativeEmptyViews: false,
                },
                { writeToken, cachedAt: now, bulkChunkSize, ftsChunkSize },
              ),
            {
              expectedGeneration,
              priority,
              signal: options.signal,
              diskFullGuard: options.diskFullGuard,
            },
          );
          cacheWrite = toCacheWriteResult(persisted);
        }

        return {
          page: {
            items: raw.map((c) => normalizeConversationSummary(c)),
            nextCursor: res.data.next_cursor ?? null,
            hasMore,
            totalCount: raw.length,
          },
          latestSeq,
          fromCache: false,
          cacheWrite,
          rawConversations: raw,
        };
      }

      const res = await apiClient.GET('/api/v1/mail/views/{id}/messages', {
        params: {
          path: { id: selection.id },
          query: {
            ...(serverCursor ? { cursor: serverCursor } : {}),
            limit,
          },
        },
        signal: options.signal,
      });

      if (!res.response.ok || !res.data) {
        if (res.response.status === 404) {
          await clearMailViewLinksOn404(
            deps,
            selection.id,
            writeToken,
            expectedGeneration,
            options,
          );
        } else if (res.response.status >= 500) {
          const cachedPage = await readOfflineFallback().catch(() => null);
          if (cachedPage && cachedPage.items.length > 0) {
            return {
              page: cachedPage,
              latestSeq: null,
              fromCache: true,
              cacheWrite: makeEmptyCacheWrite('none'),
            };
          }
        }
        throw await toMailRequestError(res, `Could not load Mail View (${res.response.status}).`);
      }

      deps.writeEpoch.recordMetadataCommitted(mailViewListSuccessKey(selection.id), writeToken);
      const latestSeq = extractLatestSeq(res.response);
      const raw = res.data.items ?? [];
      const hasMore = Boolean(res.data.has_more);
      const minDateMs = hasMore ? computeMinNonPinnedTimestampMs(raw) : null;
      const shouldReconcile = !serverCursor && (!hasMore || minDateMs !== null);

      let cacheWrite = makeEmptyCacheWrite('none');
      if (options.persist !== false && (raw.length > 0 || shouldReconcile)) {
        const persisted = await persistMailCacheWriteSafely<InternalWriteStepResult>(
          deps,
          options.backgroundCacheWrite,
          (scope) =>
            runMailListPersistenceInScope(
              deps,
              scope,
              {
                mode: 'flat',
                messages: raw,
                folderId: '',
                viewId: selection.id,
                isFirstPage: !serverCursor,
                reconcileViewLinks: shouldReconcile,
                minReconcileMs: minDateMs,
                hasMailViewSummaries,
                skipAuthoritativeEmptyViews: false,
              },
              { writeToken, cachedAt: now, bulkChunkSize, ftsChunkSize },
            ),
          {
            expectedGeneration,
            priority,
            signal: options.signal,
            diskFullGuard: options.diskFullGuard,
          },
        );
        cacheWrite = toCacheWriteResult(persisted);
      }

      return {
        page: {
          items: raw.map((m) => normalizeMessageSummary(m)),
          nextCursor: res.data.next_cursor ?? null,
          hasMore,
          totalCount: raw.length,
        },
        latestSeq,
        fromCache: false,
        cacheWrite,
        rawMessages: raw,
      };
    }

    const unifiedView = selection.kind === 'unified' ? selection.id : undefined;

    if (grouping) {
      const res = await apiClient.GET('/api/v1/mail/conversations', {
        params: {
          query: {
            ...(folderId ? { folder_id: folderId } : { view: unifiedView ?? 'all_inboxes' }),
            ...(serverCursor ? { cursor: serverCursor } : {}),
            limit,
          },
        },
        signal: options.signal,
      });

      if (!res.response.ok || !res.data) {
        if (res.response.status === 404 && folderId) {
          await evictMailFolderOn404(deps, folderId, writeToken, expectedGeneration, options);
        } else if (res.response.status >= 500) {
          const cachedPage = await readOfflineFallback().catch(() => null);
          if (cachedPage && cachedPage.items.length > 0) {
            return {
              page: cachedPage,
              latestSeq: null,
              fromCache: true,
              cacheWrite: makeEmptyCacheWrite('none'),
            };
          }
        }
        throw await toMailRequestError(
          res,
          `Could not load conversations (${res.response.status}).`,
        );
      }

      if (folderId) {
        deps.writeEpoch.recordMetadataCommitted(mailFolderListSuccessKey(folderId), writeToken);
      }
      const latestSeq = extractLatestSeq(res.response);
      const raw = res.data.items ?? [];
      let cacheWrite = makeEmptyCacheWrite('none');
      if (options.persist !== false && raw.length > 0) {
        const persisted = await persistMailCacheWriteSafely<InternalWriteStepResult>(
          deps,
          options.backgroundCacheWrite,
          (scope) =>
            runMailListPersistenceInScope(
              deps,
              scope,
              {
                mode: 'grouped',
                conversations: raw,
                folderId,
                viewId: '',
                isFirstPage: !serverCursor,
                reconcileViewLinks: false,
                minReconcileMs: null,
                hasMailViewSummaries,
                skipAuthoritativeEmptyViews,
              },
              { writeToken, cachedAt: now, bulkChunkSize, ftsChunkSize },
            ),
          {
            expectedGeneration,
            priority,
            signal: options.signal,
            diskFullGuard: options.diskFullGuard,
          },
        );
        cacheWrite = toCacheWriteResult(persisted);
      }

      return {
        page: {
          items: raw.map((c) => normalizeConversationSummary(c, folderId)),
          nextCursor: res.data.next_cursor ?? null,
          hasMore: Boolean(res.data.has_more),
          totalCount: raw.length,
        },
        latestSeq,
        fromCache: false,
        cacheWrite,
        rawConversations: raw,
      };
    }

    const res = await apiClient.GET('/api/v1/mail/messages', {
      params: {
        query: {
          ...(folderId ? { folder_id: folderId } : { view: unifiedView ?? 'all_inboxes' }),
          sort,
          ...(serverCursor ? { cursor: serverCursor } : {}),
          limit,
        },
      },
      signal: options.signal,
    });

    if (!res.response.ok || !res.data) {
      if (res.response.status === 404 && folderId) {
        await evictMailFolderOn404(deps, folderId, writeToken, expectedGeneration, options);
      } else if (res.response.status >= 500) {
        const cachedPage = await readOfflineFallback().catch(() => null);
        if (cachedPage && cachedPage.items.length > 0) {
          return {
            page: cachedPage,
            latestSeq: null,
            fromCache: true,
            cacheWrite: makeEmptyCacheWrite('none'),
          };
        }
      }
      throw await toMailRequestError(res, `Could not load messages (${res.response.status}).`);
    }

    if (folderId) {
      deps.writeEpoch.recordMetadataCommitted(mailFolderListSuccessKey(folderId), writeToken);
    }
    const latestSeq = extractLatestSeq(res.response);
    const raw = res.data.items ?? [];
    let cacheWrite = makeEmptyCacheWrite('none');
    if (options.persist !== false && raw.length > 0) {
      const persisted = await persistMailCacheWriteSafely<InternalWriteStepResult>(
        deps,
        options.backgroundCacheWrite,
        (scope) =>
          runMailListPersistenceInScope(
            deps,
            scope,
            {
              mode: 'flat',
              messages: raw,
              folderId,
              viewId: '',
              isFirstPage: !serverCursor,
              reconcileViewLinks: false,
              minReconcileMs: null,
              hasMailViewSummaries,
              skipAuthoritativeEmptyViews,
            },
            { writeToken, cachedAt: now, bulkChunkSize, ftsChunkSize },
          ),
        {
          expectedGeneration,
          priority,
          signal: options.signal,
          diskFullGuard: options.diskFullGuard,
        },
      );
      cacheWrite = toCacheWriteResult(persisted);
    }

    return {
      page: {
        items: raw.map((m) => normalizeMessageSummary(m)),
        nextCursor: res.data.next_cursor ?? null,
        hasMore: Boolean(res.data.has_more),
        totalCount: raw.length,
      },
      latestSeq,
      fromCache: false,
      cacheWrite,
      rawMessages: raw,
    };
  } catch (error) {
    if (isAbortError(error) || options.signal?.aborted || error instanceof MailRequestError) {
      throw error;
    }
    const cachedPage = await readOfflineFallback().catch(() => null);
    if (cachedPage && cachedPage.items.length > 0) {
      return {
        page: cachedPage,
        latestSeq: null,
        fromCache: true,
        cacheWrite: makeEmptyCacheWrite('none'),
      };
    }
    throw error;
  }
}

// -----------------------------------------------------------------------------
// 3. fetchConversation & fetchMessageDetail
// -----------------------------------------------------------------------------

async function persistMailConversationInStore(
  deps: MailFetchDeps,
  conv: MailConversation,
  cleanThreadId: string,
  params: {
    readonly writeToken: FenceToken;
    readonly expectedGeneration: number;
    readonly hasMailViewSummaries: boolean;
    readonly options: FetchMailConversationOptions;
  },
): Promise<MailStoreCacheWriteResult> {
  const { writeToken, expectedGeneration, hasMailViewSummaries, options } = params;
  const { fences } = deps.core;
  const convMsgs = conv.messages ?? [];
  const folderIds = Array.from(
    new Set(
      convMsgs.map((m) => m.folder_id).filter((fid): fid is string => Boolean(fid && fid.trim())),
    ),
  );
  const newestMsg = convMsgs[0];
  const convViewIds = Array.isArray(conv.views)
    ? conv.views
    : hasMailViewSummaries
      ? []
      : undefined;
  const now = options.now ?? new Date().toISOString();
  const chunkSize = normalizePositiveInt(options.chunkSize, DEFAULT_MAIL_WRITE_CHUNK_SIZE);
  const targetThreadId = conv.id.trim() || cleanThreadId;

  const convInput: MailCachedConversationInput = {
    threadId: targetThreadId,
    accountId: conv.account_id,
    primaryFolderId: folderIds[0] ?? '',
    folderIds,
    mergeFolderIds: false,
    ...(convViewIds !== undefined ? { viewIds: convViewIds, mergeViewIds: false } : {}),
    subject: conv.subject,
    latestAt: newestMsg?.received_at,
    isRead: convMsgs.length > 0 ? convMsgs.every((m) => m.is_read) : undefined,
    isFlagged: convMsgs.length > 0 ? convMsgs.some((m) => m.is_flagged) : undefined,
    detail: conv,
  };

  const msgInputs: MailCachedMessageInput[] = convMsgs.map((msg) => {
    const msgViewIds = Array.isArray(msg.views) ? msg.views : hasMailViewSummaries ? [] : undefined;
    return {
      messageId: msg.id,
      threadId: msg.thread_id || targetThreadId,
      accountId: msg.account_id || conv.account_id,
      folderId: msg.folder_id,
      dateIso: msg.received_at,
      isRead: msg.is_read,
      isFlagged: msg.is_flagged,
      ...(msgViewIds !== undefined ? { viewIds: msgViewIds, mergeViewIds: false } : {}),
      summary: msg,
    };
  });

  const persisted = await persistMailCacheWriteSafely<InternalWriteStepResult>(
    deps,
    options.backgroundCacheWrite,
    async (scope) => {
      const convOutcome = await scope.runTransaction(async (tx) => {
        const res = await upsertMailConversationsTx(tx, [convInput], {
          fences,
          writeEpoch: deps.writeEpoch,
          writeToken,
          cachedAt: now,
        });
        let removedMergedAlias = false;
        if (
          res.writtenCount > 0 &&
          targetThreadId !== cleanThreadId &&
          !deps.writeEpoch.isThreadStale(cleanThreadId, writeToken)
        ) {
          await tx.run('DELETE FROM mail_cached_conversation_folders WHERE thread_id = ?', [
            cleanThreadId,
          ]);
          await tx.run('DELETE FROM mail_cached_conversation_views WHERE thread_id = ?', [
            cleanThreadId,
          ]);
          await tx.run('DELETE FROM mail_cached_conversations WHERE thread_id = ?', [
            cleanThreadId,
          ]);
          await tx.run("DELETE FROM recent_opened_items WHERE pillar = 'mail' AND item_id = ?", [
            cleanThreadId,
          ]);
          removedMergedAlias = true;
        }
        return { ...res, removedMergedAlias };
      });
      if (!convOutcome.ok) {
        return {
          committed: false,
          skipReason: convOutcome.reason,
          writtenCount: 0,
          skippedFencedCount: 0,
          skippedStaleCount: 0,
        };
      }

      let writtenCount = convOutcome.value.writtenCount;
      let skippedFencedCount = convOutcome.value.skippedFencedCount;
      let skippedStaleCount = convOutcome.value.skippedStaleCount;

      if (convOutcome.value.committedThreadIds.length > 0) {
        deps.writeEpoch.recordThreadsCommitted(convOutcome.value.committedThreadIds, writeToken);
        fences.supersedeEntities(
          'mail',
          convOutcome.value.committedThreadIds.map((id) => ({ id })),
          writeToken,
        );
      }
      if (convOutcome.value.removedMergedAlias) {
        deps.writeEpoch.recordThreadCommitted(cleanThreadId, writeToken);
      }

      // Skip message chunks if the conversation itself was stale or fenced so
      // removed messages from an older/fenced response are never resurrected.
      if (
        msgInputs.length > 0 &&
        convOutcome.value.skippedStaleCount === 0 &&
        convOutcome.value.skippedFencedCount === 0
      ) {
        let pendingMsgRes: UpsertMailMessagesTxResult | null = null;
        const msgChunked = await scope.runChunked({
          chunkSize,
          items: msgInputs,
          writeChunk: async (tx, chunk) => {
            pendingMsgRes = null;
            pendingMsgRes = await upsertMailMessagesTx(tx, chunk, {
              userId: deps.userId,
              fences,
              writeEpoch: deps.writeEpoch,
              writeToken,
              cachedAt: now,
            });
          },
          onChunkCommitted: () => {
            const committed = pendingMsgRes;
            pendingMsgRes = null;
            if (!committed) {
              return;
            }
            writtenCount += committed.writtenCount;
            skippedFencedCount += committed.skippedFencedCount;
            skippedStaleCount += committed.skippedStaleCount;
            if (committed.committedMessageIds.length > 0) {
              deps.writeEpoch.recordMessagesCommitted(committed.committedMessageIds, writeToken);
              fences.supersedeEntities(
                'mail',
                committed.committedMessageIds.map((id) => ({ id })),
                writeToken,
              );
            }
            if (committed.committedSafeHtmlIds.length > 0) {
              deps.writeEpoch.recordSafeHtmlsCommitted(committed.committedSafeHtmlIds, writeToken);
            }
          },
        });

        if (!msgChunked.ok) {
          return {
            committed: writtenCount > 0,
            skipReason: msgChunked.stoppedReason ?? undefined,
            writtenCount,
            skippedFencedCount,
            skippedStaleCount,
          };
        }
      }

      return {
        committed: writtenCount > 0,
        writtenCount,
        skippedFencedCount,
        skippedStaleCount,
      };
    },
    {
      expectedGeneration,
      priority: resolveWritePriority(options, 'background'),
      signal: options.signal,
      diskFullGuard: options.diskFullGuard,
    },
  );

  return toCacheWriteResult(persisted);
}

export async function fetchMailConversation(
  deps: MailFetchDeps,
  options: FetchMailConversationOptions,
): Promise<FetchMailConversationResult> {
  const cleanThreadId = options.threadId.trim();
  if (!cleanThreadId) {
    return {
      conversation: null,
      latestSeq: null,
      fromCache: false,
      notFound: false,
      cacheWrite: makeEmptyCacheWrite('none'),
    };
  }

  if (options.isOffline) {
    const cached = await readMailConversation(deps.core.cache, cleanThreadId);
    return {
      conversation: cached,
      latestSeq: null,
      fromCache: cached !== null,
      notFound: false,
      cacheWrite: makeEmptyCacheWrite('none'),
    };
  }

  const { queue, fences } = deps.core;
  const expectedGeneration = options.expectedGeneration ?? queue.captureGeneration();
  const writeToken = options.fenceToken ?? fences.captureFetchToken();
  const apiClient = selectApiClient(deps, options.client);
  const hasMailViewSummaries = hasCapability(
    resolveCapabilities(deps, options),
    MOBILE_CAPABILITIES.MAIL_VIEW_SUMMARIES,
  );

  try {
    const res = await apiClient.GET('/api/v1/mail/conversations/{id}', {
      signal: options.signal,
      params: {
        path: { id: cleanThreadId },
        ...(options.includeTrash ? { query: { include_trash: true } } : {}),
      },
    });

    if (!res.response.ok) {
      if (res.response.status === 404) {
        let confirmedPermanentlyDeleted = Boolean(options.includeTrash);
        let trashConversation: MailConversation | null = null;
        let effectiveLatestSeq = extractLatestSeq(res.response);

        // Server omits Trash/Spam copies unless `include_trash=true` is set.
        // Confirm before evicting & fencing so a trashed/spammed thread stays
        // accessible offline in Trash/Spam rather than being wrongly evicted.
        if (!options.includeTrash) {
          try {
            const confirmRes = await apiClient.GET('/api/v1/mail/conversations/{id}', {
              signal: options.signal,
              params: {
                path: { id: cleanThreadId },
                query: { include_trash: true },
              },
            });
            const confirmSeq = extractLatestSeq(confirmRes.response);
            if (confirmSeq !== null) {
              effectiveLatestSeq = confirmSeq;
            }
            if (confirmRes.response.status === 404) {
              confirmedPermanentlyDeleted = true;
            } else if (confirmRes.response.ok && confirmRes.data) {
              trashConversation = confirmRes.data;
            }
          } catch (confirmErr) {
            if (isAbortError(confirmErr) || options.signal?.aborted) {
              throw confirmErr;
            }
            // Cannot confirm deletion on transient error; skip eviction & fencing.
          }
        }

        let cacheWrite = makeEmptyCacheWrite('none');
        if (trashConversation && options.persist !== false) {
          cacheWrite = await persistMailConversationInStore(
            deps,
            trashConversation,
            cleanThreadId,
            {
              writeToken,
              expectedGeneration,
              hasMailViewSummaries,
              options,
            },
          );
        } else if (
          confirmedPermanentlyDeleted &&
          !deps.writeEpoch.isThreadStale(cleanThreadId, writeToken)
        ) {
          // Synchronously fence `'mail'` BEFORE awaiting atomic eviction so any
          // concurrent in-flight fetch/safe-HTML save captured prior to this 404
          // cannot resurrect the deleted thread or its messages.
          const fenceEpoch = fences.fenceId('mail', cleanThreadId);
          const persisted = await persistMailCacheWriteSafely<InternalWriteStepResult>(
            deps,
            false,
            async (scope) => {
              const evictOutcome = await scope.runTransaction(
                async (tx) => {
                  if (deps.writeEpoch.isThreadStale(cleanThreadId, fenceEpoch)) {
                    return { skippedStale: true, affectedMessageIds: [] as readonly string[] };
                  }
                  const evictRes = await evictMailByThreadTx(tx, deps.userId, cleanThreadId, {
                    clearSearch: true,
                    clearRecents: true,
                  });
                  return {
                    skippedStale: false,
                    affectedMessageIds: evictRes.affectedMessageIds,
                  };
                },
                { useFtsLane: true },
              );
              if (!evictOutcome.ok) {
                return {
                  committed: false,
                  skipReason: evictOutcome.reason,
                  writtenCount: 0,
                  skippedFencedCount: 0,
                  skippedStaleCount: 0,
                };
              }
              if (evictOutcome.value.skippedStale) {
                return {
                  committed: false,
                  writtenCount: 0,
                  skippedFencedCount: 0,
                  skippedStaleCount: 1,
                };
              }
              deps.writeEpoch.recordThreadCommitted(cleanThreadId, fenceEpoch);
              if (evictOutcome.value.affectedMessageIds.length > 0) {
                deps.writeEpoch.recordMessagesCommitted(
                  evictOutcome.value.affectedMessageIds,
                  fenceEpoch,
                );
                deps.writeEpoch.recordSafeHtmlsCommitted(
                  evictOutcome.value.affectedMessageIds,
                  fenceEpoch,
                );
              }
              return {
                committed: true,
                writtenCount: 0,
                skippedFencedCount: 0,
                skippedStaleCount: 0,
              };
            },
            {
              expectedGeneration,
              priority: resolveWritePriority(options, 'normal'),
              diskFullGuard: options.diskFullGuard,
            },
          );
          cacheWrite = toCacheWriteResult(persisted);
        }

        // Invoke `onNotFound` strictly after fencing/eviction with errors isolated
        // so a throwing UI callback can never skip eviction or return stale cache.
        invokeOnNotFoundSafely(options.onNotFound, deps.onBackgroundError);

        return {
          conversation: null,
          ...(trashConversation ? { trashConversation } : {}),
          latestSeq: effectiveLatestSeq,
          fromCache: false,
          notFound: true,
          status: 404,
          cacheWrite,
        };
      }

      if (res.response.status >= 500) {
        const cached = await readMailConversation(deps.core.cache, cleanThreadId).catch(() => null);
        return {
          conversation: cached,
          latestSeq: null,
          fromCache: cached !== null,
          notFound: false,
          status: res.response.status,
          cacheWrite: makeEmptyCacheWrite('none'),
        };
      }

      const appTooOld = await extractMailAppTooOld(res.response, res.error);
      return {
        conversation: null,
        latestSeq: null,
        fromCache: false,
        notFound: false,
        status: res.response.status,
        ...(appTooOld ? { appTooOld } : {}),
        cacheWrite: makeEmptyCacheWrite('none'),
      };
    }

    const conv = res.data ?? null;
    const latestSeq = extractLatestSeq(res.response);
    let cacheWrite = makeEmptyCacheWrite('none');

    if (conv && options.persist !== false) {
      cacheWrite = await persistMailConversationInStore(deps, conv, cleanThreadId, {
        writeToken,
        expectedGeneration,
        hasMailViewSummaries,
        options,
      });
    }

    return {
      conversation: conv,
      latestSeq,
      fromCache: false,
      notFound: false,
      status: res.response.status,
      cacheWrite,
    };
  } catch (error) {
    if (isAbortError(error) || options.signal?.aborted) {
      throw error;
    }
    const cached = await readMailConversation(deps.core.cache, cleanThreadId).catch(() => null);
    if (cached) {
      return {
        conversation: cached,
        latestSeq: null,
        fromCache: true,
        notFound: false,
        cacheWrite: makeEmptyCacheWrite('none'),
      };
    }
    throw error;
  }
}

export async function fetchMailMessageDetail(
  deps: MailFetchDeps,
  options: FetchMailMessageDetailOptions,
): Promise<FetchMailMessageDetailResult> {
  const cleanMessageId = options.messageId.trim();
  if (!cleanMessageId) {
    return {
      message: null,
      latestSeq: null,
      fromCache: false,
      notFound: false,
      cacheWrite: makeEmptyCacheWrite('none'),
    };
  }

  if (options.isOffline) {
    const cached = await readMailMessageDetail(deps.core.cache, cleanMessageId);
    return {
      message: cached,
      latestSeq: null,
      fromCache: cached !== null,
      notFound: false,
      cacheWrite: makeEmptyCacheWrite('none'),
    };
  }

  const { queue, fences } = deps.core;
  const expectedGeneration = options.expectedGeneration ?? queue.captureGeneration();
  const writeToken = options.fenceToken ?? fences.captureFetchToken();
  const apiClient = selectApiClient(deps, options.client);
  const hasMailViewSummaries = hasCapability(
    resolveCapabilities(deps, options),
    MOBILE_CAPABILITIES.MAIL_VIEW_SUMMARIES,
  );

  try {
    const res = await apiClient.GET('/api/v1/mail/messages/{id}', {
      signal: options.signal,
      params: { path: { id: cleanMessageId } },
    });

    if (!res.response.ok) {
      if (res.response.status === 404) {
        let cacheWrite = makeEmptyCacheWrite('none');
        const nowIso = options.now ?? new Date().toISOString();
        if (!deps.writeEpoch.isMessageStale(cleanMessageId, writeToken)) {
          // Synchronously fence `'mail'` BEFORE awaiting atomic eviction so any
          // concurrent in-flight detail or safe-HTML save cannot resurrect it.
          const fenceEpoch = fences.fenceId('mail', cleanMessageId);
          const persisted = await persistMailCacheWriteSafely<InternalWriteStepResult>(
            deps,
            false,
            async (scope) => {
              const evictOutcome = await scope.runTransaction(
                async (tx) => {
                  if (deps.writeEpoch.isMessageStale(cleanMessageId, fenceEpoch)) {
                    return { skippedStale: true, recordThreadId: '' };
                  }
                  const msgRow = await tx.getFirst<{
                    readonly thread_id: string;
                    readonly folder_id: string;
                  }>('SELECT thread_id, folder_id FROM mail_cached_messages WHERE message_id = ?', [
                    cleanMessageId,
                  ]);
                  const searchRow = await tx.getFirst<{
                    readonly thread_id: string;
                    readonly folder_id: string;
                  }>('SELECT thread_id, folder_id FROM mail_search_items WHERE message_id = ?', [
                    cleanMessageId,
                  ]);
                  const parentThreadId = (msgRow?.thread_id ?? searchRow?.thread_id ?? '').trim();
                  const deletedMessageFolderIds = dedupeMailIds([
                    msgRow?.folder_id,
                    searchRow?.folder_id,
                  ]);

                  await evictMailMessagesTx(tx, deps.userId, [cleanMessageId], {
                    clearSearch: true,
                    clearRecents: true,
                  });

                  // Patch or evict the parent conversation using the shared cleanup helper
                  // so stale views, message counts, folder links, and empty-thread eviction
                  // match `mail-reconcile.ts`.
                  let recordThreadId = '';
                  if (parentThreadId) {
                    if (deps.writeEpoch.isThreadStale(parentThreadId, fenceEpoch)) {
                      await patchStaleThreadDetailAfterMessageDeleteTx(
                        tx,
                        parentThreadId,
                        cleanMessageId,
                        nowIso,
                      );
                    } else {
                      recordThreadId = parentThreadId;
                      const remainingRow = await tx.getFirst<{ readonly count: number }>(
                        'SELECT COUNT(*) AS count FROM mail_cached_messages WHERE thread_id = ?',
                        [parentThreadId],
                      );
                      const remainingCachedMessagesCount = Number(remainingRow?.count ?? 0);

                      const convRow = await tx.getFirst<CachedConversationPatchRow>(
                        `SELECT thread_id, account_id, primary_folder_id, folder_ids_json,
                                latest_at_ms, summary_json, detail_json
                         FROM mail_cached_conversations
                         WHERE thread_id = ?`,
                        [parentThreadId],
                      );

                      if (convRow) {
                        await patchOrDeleteParentConversationAfterMessageDeleteTx(
                          tx,
                          convRow,
                          cleanMessageId,
                          deletedMessageFolderIds,
                          remainingCachedMessagesCount,
                          nowIso,
                        );
                      } else if (remainingCachedMessagesCount === 0) {
                        const remainingSearchRow = await tx.getFirst<{ readonly count: number }>(
                          'SELECT COUNT(*) AS count FROM mail_search_items WHERE thread_id = ?',
                          [parentThreadId],
                        );
                        if (Number(remainingSearchRow?.count ?? 0) === 0) {
                          await tx.run(
                            `DELETE FROM recent_opened_items WHERE pillar = 'mail' AND item_id = ?`,
                            [parentThreadId],
                          );
                        }
                      }
                    }
                  }

                  return { skippedStale: false, recordThreadId };
                },
                { useFtsLane: true },
              );
              if (!evictOutcome.ok) {
                return {
                  committed: false,
                  skipReason: evictOutcome.reason,
                  writtenCount: 0,
                  skippedFencedCount: 0,
                  skippedStaleCount: 0,
                };
              }
              if (evictOutcome.value.skippedStale) {
                return {
                  committed: false,
                  writtenCount: 0,
                  skippedFencedCount: 0,
                  skippedStaleCount: 1,
                };
              }
              deps.writeEpoch.recordMessageCommitted(cleanMessageId, fenceEpoch);
              deps.writeEpoch.recordSafeHtmlCommitted(cleanMessageId, fenceEpoch);
              recordMailSearchItemsCommitted(deps.writeEpoch, [cleanMessageId], fenceEpoch);
              if (evictOutcome.value.recordThreadId) {
                deps.writeEpoch.recordThreadCommitted(
                  evictOutcome.value.recordThreadId,
                  fenceEpoch,
                );
              }
              return {
                committed: true,
                writtenCount: 0,
                skippedFencedCount: 0,
                skippedStaleCount: 0,
              };
            },
            {
              expectedGeneration,
              priority: resolveWritePriority(options, 'normal'),
              diskFullGuard: options.diskFullGuard,
            },
          );
          cacheWrite = toCacheWriteResult(persisted);
        }
        invokeOnNotFoundSafely(options.onNotFound, deps.onBackgroundError);
        return {
          message: null,
          latestSeq: extractLatestSeq(res.response),
          fromCache: false,
          notFound: true,
          status: 404,
          cacheWrite,
        };
      }

      if (res.response.status >= 500) {
        const cached = await readMailMessageDetail(deps.core.cache, cleanMessageId).catch(
          () => null,
        );
        return {
          message: cached,
          latestSeq: null,
          fromCache: cached !== null,
          notFound: false,
          status: res.response.status,
          cacheWrite: makeEmptyCacheWrite('none'),
        };
      }

      const appTooOld = await extractMailAppTooOld(res.response, res.error);
      return {
        message: null,
        latestSeq: null,
        fromCache: false,
        notFound: false,
        status: res.response.status,
        ...(appTooOld ? { appTooOld } : {}),
        cacheWrite: makeEmptyCacheWrite('none'),
      };
    }

    const detail = res.data ?? null;
    const latestSeq = extractLatestSeq(res.response);
    let cacheWrite = makeEmptyCacheWrite('none');

    if (detail && options.persist !== false) {
      const detailViewIds = Array.isArray(detail.views)
        ? detail.views
        : hasMailViewSummaries
          ? []
          : undefined;
      const now = options.now ?? new Date().toISOString();

      const msgInput: MailCachedMessageInput = {
        messageId: detail.id.trim() || cleanMessageId,
        threadId: detail.thread_id,
        accountId: detail.account_id,
        folderId: detail.folder_id,
        dateIso: detail.received_at,
        isRead: detail.is_read,
        isFlagged: detail.is_flagged,
        ...(detailViewIds !== undefined ? { viewIds: detailViewIds, mergeViewIds: false } : {}),
        detail,
      };

      const persisted = await persistMailCacheWriteSafely<InternalWriteStepResult>(
        deps,
        options.backgroundCacheWrite,
        async (scope) => {
          const outcome = await scope.runTransaction((tx) =>
            upsertMailMessagesTx(tx, [msgInput], {
              userId: deps.userId,
              fences,
              writeEpoch: deps.writeEpoch,
              writeToken,
              cachedAt: now,
            }),
          );
          if (!outcome.ok) {
            return {
              committed: false,
              skipReason: outcome.reason,
              writtenCount: 0,
              skippedFencedCount: 0,
              skippedStaleCount: 0,
            };
          }
          if (outcome.value.committedMessageIds.length > 0) {
            deps.writeEpoch.recordMessagesCommitted(outcome.value.committedMessageIds, writeToken);
            fences.supersedeEntities(
              'mail',
              outcome.value.committedMessageIds.map((id) => ({ id })),
              writeToken,
            );
          }
          if (outcome.value.committedSafeHtmlIds.length > 0) {
            deps.writeEpoch.recordSafeHtmlsCommitted(
              outcome.value.committedSafeHtmlIds,
              writeToken,
            );
          }
          return {
            committed: outcome.value.writtenCount > 0,
            writtenCount: outcome.value.writtenCount,
            skippedFencedCount: outcome.value.skippedFencedCount,
            skippedStaleCount: outcome.value.skippedStaleCount,
          };
        },
        {
          expectedGeneration,
          priority: resolveWritePriority(options, 'background'),
          signal: options.signal,
          diskFullGuard: options.diskFullGuard,
        },
      );
      cacheWrite = toCacheWriteResult(persisted);
    }

    return {
      message: detail,
      latestSeq,
      fromCache: false,
      notFound: false,
      status: res.response.status,
      cacheWrite,
    };
  } catch (error) {
    if (isAbortError(error) || options.signal?.aborted) {
      throw error;
    }
    const cached = await readMailMessageDetail(deps.core.cache, cleanMessageId).catch(() => null);
    if (cached) {
      return {
        message: cached,
        latestSeq: null,
        fromCache: true,
        notFound: false,
        cacheWrite: makeEmptyCacheWrite('none'),
      };
    }
    throw error;
  }
}

// -----------------------------------------------------------------------------
// 4. fetchMessageHtml (ADR-0034 safe HTML vs loadRemote: true)
// -----------------------------------------------------------------------------

export async function fetchMailMessageHtml(
  deps: MailFetchDeps,
  options: FetchMailMessageHtmlOptions,
): Promise<FetchMailMessageHtmlResult> {
  const cleanMessageId = options.messageId.trim();
  const loadRemote = Boolean(options.loadRemote);

  if (!cleanMessageId) {
    return {
      html: null,
      latestSeq: null,
      fromCache: false,
      notFound: false,
      hasUnresolvedInlineImages: false,
      cacheWrite: makeEmptyCacheWrite('none'),
    };
  }

  if (options.isOffline) {
    if (loadRemote) {
      return {
        html: null,
        latestSeq: null,
        fromCache: false,
        notFound: false,
        hasUnresolvedInlineImages: false,
        cacheWrite: makeEmptyCacheWrite('none'),
      };
    }
    const cached = await readMailSafeHtml(
      { cache: deps.core.cache, userId: deps.userId },
      cleanMessageId,
    );
    return {
      html: (cached as PreparedMailHtml | null) ?? null,
      latestSeq: null,
      fromCache: cached !== null,
      notFound: false,
      hasUnresolvedInlineImages: false,
      cacheWrite: makeEmptyCacheWrite('none'),
    };
  }

  const { queue, fences } = deps.core;
  const expectedGeneration = options.expectedGeneration ?? queue.captureGeneration();
  const writeToken = options.fenceToken ?? fences.captureFetchToken();
  const supportsInlineCid =
    options.inlineCid ??
    hasCapability(resolveCapabilities(deps, options), MOBILE_CAPABILITIES.MAIL_HTML_INLINE_CID);
  const transport = deps.httpTransport;
  const resolvedInstanceUrl = transport?.instanceUrl?.trim() || 'https://outpost.local';

  // Snapshot parent IDs from SQLite BEFORE network I/O when omitted by caller so
  // a concurrent folder/account/thread eviction that deletes the message row while
  // HTML is in flight still trips parent-aware `'mail'` fencing on save (no orphan
  // `mail:html:*` leaks).
  let resolvedThreadId = options.threadId?.trim() || null;
  let resolvedFolderId = options.folderId?.trim() || null;
  let resolvedAccountId = options.accountId?.trim() || null;
  if (
    !loadRemote &&
    options.persist !== false &&
    (!resolvedThreadId || !resolvedFolderId || !resolvedAccountId)
  ) {
    const knownParents = await deps.core.cache
      .withDatabase(async (db) => {
        const msgRow = await db.getFirst<{
          readonly thread_id: string;
          readonly account_id: string;
          readonly folder_id: string;
        }>(
          'SELECT thread_id, account_id, folder_id FROM mail_cached_messages WHERE message_id = ?',
          [cleanMessageId],
        );
        if (msgRow) {
          return msgRow;
        }
        return db.getFirst<{
          readonly thread_id: string;
          readonly account_id: string;
          readonly folder_id: string;
        }>('SELECT thread_id, account_id, folder_id FROM mail_search_items WHERE message_id = ?', [
          cleanMessageId,
        ]);
      })
      .catch(() => null);
    if (knownParents) {
      resolvedThreadId = resolvedThreadId || knownParents.thread_id.trim() || null;
      resolvedFolderId = resolvedFolderId || knownParents.folder_id.trim() || null;
      resolvedAccountId = resolvedAccountId || knownParents.account_id.trim() || null;
    }
  }

  let prepared: PreparedMailHtml | null = null;
  let latestSeq: string | null = null;
  let hasUnresolvedInlineImages = false;

  // Path 1: Direct Bearer `httpTransport.fetchImpl` with full `cid:` inline-image resolution.
  if (transport && transport.instanceUrl.trim()) {
    const rawToken = await Promise.resolve(transport.getAccessToken()).catch(() => null);
    const accessToken = typeof rawToken === 'string' ? rawToken.trim() : '';
    if (accessToken) {
      let htmlResponseStatus: number | null = null;
      let htmlLatestSeq: string | null = null;
      let htmlAppTooOld: AppTooOldDetails | undefined;
      let hasTransientInlineImageFailure = false;

      const observingFetch: typeof fetch = async (input, init) => {
        const rawUrl =
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        const isHtmlEndpoint = isMessageHtmlEndpointUrl(rawUrl, cleanMessageId);
        let response: Response;
        try {
          response = await transport.fetchImpl(input, init);
        } catch (fetchErr) {
          if (!isHtmlEndpoint && !options.signal?.aborted && !isAbortError(fetchErr)) {
            hasTransientInlineImageFailure = true;
          }
          throw fetchErr;
        }
        if (htmlResponseStatus === null && isHtmlEndpoint) {
          htmlResponseStatus = response.status;
          htmlLatestSeq = extractLatestSeq(response);
          if (response.status === 426) {
            const parsed426 = await parseAppTooOldResponse(response);
            if (parsed426.minMobileProtocolRevision !== undefined) {
              htmlAppTooOld = parsed426;
            }
          }
        } else if (!isHtmlEndpoint && isTransientInlineImageStatus(response.status)) {
          hasTransientInlineImageFailure = true;
        }
        return response;
      };

      try {
        prepared = await fetchAndPrepareMailHtml({
          instanceUrl: transport.instanceUrl,
          messageId: cleanMessageId,
          accessToken,
          loadRemote,
          inlineCid: supportsInlineCid,
          protocolRevision: transport.protocolRevision,
          ...(options.maxInlineImageBytes !== undefined
            ? { maxInlineImageBytes: options.maxInlineImageBytes }
            : {}),
          signal: options.signal,
          fetchImpl: observingFetch,
        });
        latestSeq = htmlLatestSeq;
        if (hasTransientInlineImageFailure) {
          hasUnresolvedInlineImages = true;
        }
      } catch (error) {
        if (isAbortError(error) || options.signal?.aborted) {
          throw error;
        }
        if (htmlResponseStatus === 404) {
          // HTTP 404 on `/html` means the message has no HTML part (not an error and
          // must NOT evict or fence the message itself).
          return {
            html: null,
            latestSeq: htmlLatestSeq,
            fromCache: false,
            notFound: true,
            hasUnresolvedInlineImages: false,
            cacheWrite: makeEmptyCacheWrite('none'),
          };
        }
        if (htmlResponseStatus !== null) {
          if (htmlResponseStatus < 200 || htmlResponseStatus >= 300) {
            throw new MailRequestError(
              htmlResponseStatus,
              `Failed to fetch message HTML (${htmlResponseStatus}).`,
              undefined,
              htmlAppTooOld,
            );
          }
          // Preserve original JSON parse / pipeline errors on 2xx responses.
          throw error;
        }
        // Transport failed before obtaining an HTTP response — fall through to `apiClient`.
        prepared = null;
      }
    }
  }

  // Path 2: `apiClient` fallback when `httpTransport` is absent, lacks a token, or threw
  // before receiving an HTTP response. Skips persistence when `inline_images.length > 0`.
  if (!prepared) {
    const apiClient = selectApiClient(deps, options.client);
    const query: { load_remote?: boolean; inline_cid?: boolean } = {};
    if (loadRemote) {
      query.load_remote = true;
    }
    if (supportsInlineCid) {
      query.inline_cid = true;
    }

    const res = await apiClient.GET('/api/v1/mail/messages/{id}/html', {
      signal: options.signal,
      params: {
        path: { id: cleanMessageId },
        ...(Object.keys(query).length > 0 ? { query } : {}),
      },
    });

    latestSeq = extractLatestSeq(res.response);

    if (res.response.status === 404) {
      return {
        html: null,
        latestSeq,
        fromCache: false,
        notFound: true,
        hasUnresolvedInlineImages: false,
        cacheWrite: makeEmptyCacheWrite('none'),
      };
    }

    if (!res.response.ok || !res.data) {
      throw await toMailRequestError(res, `Failed to fetch message HTML (${res.response.status}).`);
    }

    const rawDoc = res.data as unknown as MailMessageHtmlResource;
    const inlineImages = rawDoc.inline_images ?? [];
    hasUnresolvedInlineImages = inlineImages.length > 0;
    prepared = prepareMailHtmlDocument(
      {
        ...rawDoc,
        inline_images: inlineImages,
      },
      { instanceUrl: resolvedInstanceUrl },
    );
  }

  // ADR-0034 hard invariant: NEVER persist `loadRemote: true` HTML or partial
  // `apiClient` fallback HTML with unresolved `inline_images`.
  if (loadRemote || options.persist === false || hasUnresolvedInlineImages) {
    return {
      html: prepared,
      latestSeq,
      fromCache: false,
      notFound: false,
      hasUnresolvedInlineImages,
      cacheWrite: makeEmptyCacheWrite('none'),
    };
  }

  if (!isSafeBlockedMailHtmlDocument(prepared)) {
    return {
      html: prepared,
      latestSeq,
      fromCache: false,
      notFound: false,
      hasUnresolvedInlineImages,
      cacheWrite: {
        ...makeEmptyCacheWrite('skipped'),
        rejectedReason: 'invalid_document',
      },
    };
  }

  if (prepared.messageId.trim() !== cleanMessageId) {
    return {
      html: prepared,
      latestSeq,
      fromCache: false,
      notFound: false,
      hasUnresolvedInlineImages,
      cacheWrite: {
        ...makeEmptyCacheWrite('skipped'),
        rejectedReason: 'message_id_mismatch',
      },
    };
  }

  const safeDoc: CachedSafeMailHtmlDocument = prepared;
  const now = options.now ?? new Date().toISOString();

  const persisted = await persistMailCacheWriteSafely<InternalWriteStepResult>(
    deps,
    options.backgroundCacheWrite,
    async (scope) => {
      const outcome = await scope.runTransaction((tx) =>
        saveMailSafeHtmlTx(tx, cleanMessageId, safeDoc, {
          userId: deps.userId,
          fences,
          writeEpoch: deps.writeEpoch,
          writeToken,
          cachedAt: now,
          threadId: resolvedThreadId,
          folderId: resolvedFolderId,
          accountId: resolvedAccountId,
        }),
      );

      if (!outcome.ok) {
        return {
          committed: false,
          skipReason: outcome.reason,
          writtenCount: 0,
          skippedFencedCount: 0,
          skippedStaleCount: 0,
        };
      }

      if (outcome.value.saved) {
        deps.writeEpoch.recordSafeHtmlCommitted(cleanMessageId, writeToken);
      }

      return {
        committed: outcome.value.saved,
        writtenCount: outcome.value.saved ? 1 : 0,
        skippedFencedCount: outcome.value.rejectedReason === 'fenced' ? 1 : 0,
        skippedStaleCount: outcome.value.rejectedReason === 'stale_epoch' ? 1 : 0,
        rejectedReason: outcome.value.rejectedReason,
        location: outcome.value.location,
      };
    },
    {
      expectedGeneration,
      priority: resolveWritePriority(options, 'background'),
      signal: options.signal,
      diskFullGuard: options.diskFullGuard,
    },
  );

  return {
    html: prepared,
    latestSeq,
    fromCache: false,
    notFound: false,
    hasUnresolvedInlineImages,
    cacheWrite: toCacheWriteResult(persisted),
  };
}

// -----------------------------------------------------------------------------
// Bound factory
// -----------------------------------------------------------------------------

/**
 * Creates bound `MailFetchOperations` scoped to one `(Instance, User)` Mail
 * store instance (`ADR-0036`).
 */
export function createMailFetchOperations(deps: MailFetchDeps): MailFetchOperations {
  return {
    fetchAccounts: (options) => fetchMailAccounts(deps, options),
    fetchFolders: (options) => fetchMailFolders(deps, options),
    fetchViews: (options) => fetchMailViews(deps, options),
    fetchFollowUpCounts: (options) => fetchMailFollowUpCounts(deps, options),
    fetchSnoozeCounts: (options) => fetchMailSnoozeCounts(deps, options),
    fetchVips: (options) => fetchMailVips(deps, options),
    fetchFollowUps: (options) => fetchMailFollowUps(deps, options),
    fetchDraftsView: (options) => fetchMailDraftsView(deps, options),
    fetchScheduled: (options) => fetchMailScheduled(deps, options),
    fetchOutbox: (options) => fetchMailOutbox(deps, options),

    fetchListPage: (options) => fetchMailListPage(deps, options),
    fetchConversation: (options) => fetchMailConversation(deps, options),
    fetchMessageDetail: (options) => fetchMailMessageDetail(deps, options),
    fetchMessageHtml: (options) => fetchMailMessageHtml(deps, options),
  };
}
