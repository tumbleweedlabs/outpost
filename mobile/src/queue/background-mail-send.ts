import { IDEMPOTENCY_KEY_HEADER } from '@outpost/api-client';

import { DEFAULT_MOBILE_PROTOCOL_REVISION } from '../../modules/outpost-auth-store/src/types';
import {
  mergeCapabilities,
  normalizeCapabilities,
  type CapabilitySource,
} from '../auth/capabilities';
import { AUTH_LOCK_TIMEOUT_ERROR_CODE, type RefreshSessionOptions } from '../auth/store';
import type {
  AppTooOldDetails,
  RefreshTokenResult,
  TerminalWipeEvent,
  TerminalWipeReason,
} from '../core/contracts';
import {
  MOBILE_PROTOCOL_HEADER,
  isAbortError,
  normalizeInstanceUrl,
  parseAppTooOldResponse,
} from '../core/http';
import type {
  DurableMailStagingStore,
  DurableStore,
  PendingChangeRecord,
} from '../storage';
import { createSystemSyncClock, type SyncClock } from '../sync/types';
import {
  MAIL_PENDING_ACTIONS,
  MAIL_QUEUE_ERROR_CODES,
  MAIL_SEND_AUTO_REPLAY_WINDOW_MS,
  registerMailReplayRules,
  type MailDraftCreatePayload,
  type MailDraftSendPayload,
  type MailDraftUpdatePayload,
} from './mail-replay-rules';
import {
  BACKGROUND_REFRESH_LOCK_TIMEOUT_MS,
  runBackgroundRefresh,
  type BackgroundRefreshConditions,
  type BackgroundRefreshResult,
  type BackgroundRefreshStepHandlers,
  type BackgroundRefreshTrigger,
  type PushNewMailWakePayload,
} from './background-refresh';
import { createPendingChangesRegistry } from './registry';
import type { PendingReplayContext, PendingReplayOutcome, QueueAuthSession } from './types';
import {
  cancelWaitingMailReminder,
  type WaitingMailReminderController,
  type WaitingReminderNotificationsAdapter,
} from './waiting-reminder';

export const BACKGROUND_MAIL_SEND_TASK_NAME = 'outpost-background-mail-send';
export const DEFAULT_BACKGROUND_MAIL_SEND_MINIMUM_INTERVAL_MINUTES = 15;
export const DEFAULT_BACKGROUND_PROCESSING_INTERVAL_MINUTES = 60;

/** Mirrors `outpost-background-refresh`'s status enum without eager native imports. */
export const BACKGROUND_TASK_STATUS = {
  Restricted: 1,
  Available: 2,
} as const;

/** Result codes returned from JS task execution back to `expo-task-manager` / native schedulers. */
export const BACKGROUND_TASK_RESULT = {
  Success: 1,
  Failed: 2,
} as const;

export type BackgroundTaskResultCode =
  (typeof BACKGROUND_TASK_RESULT)[keyof typeof BACKGROUND_TASK_RESULT];

export interface BackgroundTaskExecutionBody {
  readonly data?: unknown;
  readonly error?: unknown;
  readonly executionInfo?: {
    readonly eventId?: string;
    readonly taskName?: string;
    readonly appState?: string;
  };
}

export interface BackgroundTaskRegisterOptions {
  readonly minimumInterval?: number;
  readonly processingInterval?: number;
  readonly processingRequiresExternalPower?: boolean;
}

export interface BackgroundTaskExpirationEvent {
  readonly trigger?: string;
  readonly reference?: string;
}

export interface BackgroundMailSendTaskAdapter {
  defineTask(
    taskName: string,
    executor: (body?: BackgroundTaskExecutionBody) => Promise<number>,
  ): void;
  isTaskDefined(taskName: string): boolean;
  getStatusAsync(): Promise<number>;
  isTaskRegisteredAsync(taskName: string): Promise<boolean>;
  getTaskOptionsAsync?(taskName: string): Promise<BackgroundTaskRegisterOptions | null>;
  registerTaskAsync(taskName: string, options?: BackgroundTaskRegisterOptions): Promise<void>;
  unregisterTaskAsync(taskName: string): Promise<void>;
  addExpirationListener?(listener: (event?: BackgroundTaskExpirationEvent) => void): {
    remove(): void;
  };
}

export interface BackgroundAuthSession {
  readonly state: QueueAuthSession['state'];
  readonly getAccessToken: QueueAuthSession['getAccessToken'];
  readonly refreshSession: (options?: RefreshSessionOptions) => Promise<RefreshTokenResult>;
}

export interface RunBackgroundMailSendPassOptions {
  readonly instanceUrl: string;
  readonly durableStore: DurableStore;
  readonly stagingStore: DurableMailStagingStore;
  readonly authSession: BackgroundAuthSession;
  readonly getCapabilities?: () => CapabilitySource;
  readonly fetchImpl?: typeof fetch;
  readonly clock?: SyncClock;
  readonly protocolRevision?: number;
  readonly signal?: AbortSignal;
  /** Cancels the ~2h local notification immediately when a queued email sends in background. */
  readonly reminderController?: Pick<WaitingMailReminderController, 'cancelForQueuedEmail'> | null;
  /** Fallback notifications adapter used when `reminderController` is omitted (e.g. headless wakeup). */
  readonly notificationsAdapter?: WaitingReminderNotificationsAdapter | null;
  /** Invoked on HTTP 426 `app_too_old` (local data is preserved untouched per ADR-0037). */
  readonly onAppTooOld?: (details: AppTooOldDetails) => void;
  /** Invoked on terminal auth revocation (`refresh_rejected` / `auth_revoked`). */
  readonly onTerminalAuthRejection?: (event: TerminalWipeEvent) => void | Promise<void>;
  /** Invoked when any row in `durable.db` was mutated so a mounted foreground queue can refresh. */
  readonly onQueueMutated?: () => void | Promise<void>;
}

export type BackgroundMailSendHaltReason =
  | 'app_too_old'
  | 'terminal_rejected'
  | 'transient_auth_error'
  | 'auth_lock_busy'
  | 'aborted'
  | null;

export interface BackgroundMailSendPassResult {
  readonly taskResult: 'success' | 'failed';
  readonly refreshedToken: boolean;
  readonly sentIds: readonly string[];
  readonly expiredIds: readonly string[];
  readonly skippedCalendarInviteIds: readonly string[];
  readonly waitingUserIds: readonly string[];
  readonly conflictIds: readonly string[];
  readonly failedIds: readonly string[];
  readonly retryableIds: readonly string[];
  readonly haltedReason: BackgroundMailSendHaltReason;
}

interface ExpoTaskManagerLike {
  defineTask(
    taskName: string,
    executor: (body?: BackgroundTaskExecutionBody) => Promise<unknown>,
  ): void;
  isTaskDefined(taskName: string): boolean;
  isTaskRegisteredAsync(taskName: string): Promise<boolean>;
  getTaskOptionsAsync?(taskName: string): Promise<BackgroundTaskRegisterOptions | null>;
}

interface OutpostBackgroundRefreshLike {
  getStatusAsync(): Promise<number>;
  registerTaskAsync(taskName: string, options?: BackgroundTaskRegisterOptions): Promise<void>;
  unregisterTaskAsync(taskName: string): Promise<void>;
  addExpirationListener?(listener: (event?: BackgroundTaskExpirationEvent) => void): {
    remove(): void;
  };
}

export interface PushNewMailWakeStepContext {
  readonly signal: AbortSignal;
  /** Same session, with every refresh bounded by the 3-second lock timeout. */
  readonly authSession: BackgroundAuthSession;
  readonly wake: PushNewMailWakePayload;
  readonly isForeground: () => boolean;
}

function formatError(error: unknown): string {
  if (error instanceof Error && error.message) {
    return error.message;
  }
  if (typeof error === 'string' && error) {
    return error;
  }
  return 'Network request failed';
}

function buildWipeEvent(
  baseUrl: string,
  authSession: BackgroundAuthSession,
  reason: TerminalWipeReason,
): TerminalWipeEvent {
  const familyId =
    authSession.state.status === 'signed_in' ? authSession.state.familyId : undefined;
  return {
    reason,
    instanceUrl: baseUrl,
    ...(familyId ? { familyId } : {}),
  };
}

function extractLocalDraftId(payload: MailDraftSendPayload): string | null {
  return typeof payload.localDraftId === 'string' && payload.localDraftId.trim()
    ? payload.localDraftId.trim()
    : null;
}

function extractServerDraftId(payload: MailDraftSendPayload): string | null {
  return typeof payload.serverDraftId === 'string' && payload.serverDraftId.trim()
    ? payload.serverDraftId.trim()
    : null;
}

function isSendExpired24h(record: PendingChangeRecord, nowMs: number): boolean {
  const payload = (record.payload ?? {}) as MailDraftSendPayload;
  const referenceIso = payload.manualReconfirmedAt?.trim() || record.createdAt;
  const referenceMs = Date.parse(referenceIso);
  return Number.isFinite(referenceMs) && nowMs - referenceMs >= MAIL_SEND_AUTO_REPLAY_WINDOW_MS;
}

function hasDraftPayloadCalendarInvite(record: PendingChangeRecord): boolean {
  if (!record.payload || typeof record.payload !== 'object') {
    return false;
  }
  if (record.action === MAIL_PENDING_ACTIONS.DRAFT_SEND) {
    const payload = record.payload as MailDraftSendPayload;
    return Boolean(
      payload.hasCalendarInvite ||
      (payload.draftForStagedFlush?.calendar_invite !== undefined &&
        payload.draftForStagedFlush?.calendar_invite !== null),
    );
  }
  if (
    record.action === MAIL_PENDING_ACTIONS.DRAFT_CREATE ||
    record.action === MAIL_PENDING_ACTIONS.DRAFT_UPDATE
  ) {
    const payload = record.payload as MailDraftCreatePayload | MailDraftUpdatePayload;
    return payload.draft?.calendar_invite !== undefined && payload.draft?.calendar_invite !== null;
  }
  return false;
}

async function isQueuedSendCalendarInvite(
  record: PendingChangeRecord,
  chainForItem: readonly PendingChangeRecord[],
  stagingStore: DurableMailStagingStore,
): Promise<boolean> {
  if (hasDraftPayloadCalendarInvite(record)) {
    return true;
  }
  for (const item of chainForItem) {
    if (hasDraftPayloadCalendarInvite(item)) {
      return true;
    }
  }
  const payload = (record.payload ?? {}) as MailDraftSendPayload;
  const localDraftId = extractLocalDraftId(payload);
  if (localDraftId) {
    const link = await stagingStore.getDraftLink(localDraftId);
    if (link?.hasCalendarInvite) {
      return true;
    }
  }
  const serverDraftId = extractServerDraftId(payload);
  if (serverDraftId) {
    const link = await stagingStore.getDraftLinkByServerId(serverDraftId);
    if (link?.hasCalendarInvite) {
      return true;
    }
  }
  return false;
}

function buildReplayContext<TPayload>(options: {
  readonly baseUrl: string;
  readonly record: PendingChangeRecord;
  readonly accessToken: string;
  readonly protocolRevision: number;
  readonly signal: AbortSignal;
  readonly fetchImpl: typeof fetch;
  readonly clock: SyncClock;
}): PendingReplayContext<TPayload> {
  const { baseUrl, record, accessToken, protocolRevision, signal, fetchImpl, clock } = options;

  const buildHeaders = (
    extra?: HeadersInit,
    headerOpts?: {
      readonly includeIdempotencyKey?: boolean;
      readonly includeIfMatch?: boolean;
    },
  ): Headers => {
    const headers = new Headers(extra);
    headers.set('Authorization', `Bearer ${accessToken}`);
    headers.set(MOBILE_PROTOCOL_HEADER, String(protocolRevision));
    if (headerOpts?.includeIdempotencyKey !== false) {
      headers.set(IDEMPOTENCY_KEY_HEADER, record.idempotencyKey);
    }
    if (
      headerOpts?.includeIfMatch !== false &&
      record.ifMatch !== null &&
      record.ifMatch.trim().length > 0
    ) {
      headers.set('If-Match', record.ifMatch);
    }
    return headers;
  };

  const sendRequest: PendingReplayContext<TPayload>['sendRequest'] = async (
    requestPath,
    init = {},
  ) => {
    const {
      jsonBody,
      includeIdempotencyKey = true,
      includeIfMatch = true,
      headers: extraHeaders,
      body: rawBody,
      ...restInit
    } = init;
    const url = /^https?:\/\//i.test(requestPath)
      ? requestPath
      : `${baseUrl}${requestPath.startsWith('/') ? requestPath : `/${requestPath}`}`;
    const headers = buildHeaders(extraHeaders, {
      includeIdempotencyKey,
      includeIfMatch,
    });
    if (!headers.has('Accept')) {
      headers.set('Accept', 'application/json');
    }
    let body = rawBody;
    if (jsonBody !== undefined) {
      if (!headers.has('Content-Type')) {
        headers.set('Content-Type', 'application/json');
      }
      body = JSON.stringify(jsonBody);
    }
    return fetchImpl(url, {
      ...restInit,
      headers,
      body,
      signal,
      cache: 'no-store',
    });
  };

  return {
    instanceUrl: baseUrl,
    record: record as PendingChangeRecord & { readonly payload: TPayload },
    accessToken,
    protocolRevision,
    signal,
    fetchImpl,
    nowMs: () => clock.now(),
    buildHeaders: (extra) => buildHeaders(extra),
    sendRequest,
  };
}

async function fetchHeadlessCapabilities(options: {
  readonly baseUrl: string;
  readonly accessToken: string;
  readonly protocolRevision: number;
  readonly fetchImpl: typeof fetch;
  readonly signal: AbortSignal;
}): Promise<
  | { readonly kind: 'ok'; readonly capabilities: readonly string[] }
  | { readonly kind: 'app_too_old'; readonly details: AppTooOldDetails }
> {
  const { baseUrl, accessToken, protocolRevision, fetchImpl, signal } = options;
  const commonHeaders: Record<string, string> = {
    Accept: 'application/json',
    [MOBILE_PROTOCOL_HEADER]: String(protocolRevision),
  };

  try {
    const [metaRes, userCapsRes] = await Promise.all([
      fetchImpl(`${baseUrl}/api/v1/meta`, {
        method: 'GET',
        headers: commonHeaders,
        signal,
        cache: 'no-store',
      }).catch(() => null),
      fetchImpl(`${baseUrl}/api/v1/me/capabilities`, {
        method: 'GET',
        headers: {
          ...commonHeaders,
          Authorization: `Bearer ${accessToken}`,
        },
        signal,
        cache: 'no-store',
      }).catch(() => null),
    ]);

    if (metaRes?.status === 426) {
      return { kind: 'app_too_old', details: await parseAppTooOldResponse(metaRes) };
    }
    if (userCapsRes?.status === 426) {
      return { kind: 'app_too_old', details: await parseAppTooOldResponse(userCapsRes) };
    }

    let metaCaps: readonly string[] | null = null;
    if (metaRes?.ok) {
      const parsed = (await metaRes.json().catch(() => null)) as {
        readonly capabilities?: unknown;
      } | null;
      if (Array.isArray(parsed?.capabilities)) {
        metaCaps = parsed.capabilities.filter((item): item is string => typeof item === 'string');
      }
    }

    let userCaps: readonly string[] | null = null;
    if (userCapsRes?.ok) {
      const parsed = (await userCapsRes.json().catch(() => null)) as {
        readonly capabilities?: unknown;
      } | null;
      if (Array.isArray(parsed?.capabilities)) {
        userCaps = parsed.capabilities.filter((item): item is string => typeof item === 'string');
      }
    }

    return { kind: 'ok', capabilities: mergeCapabilities(metaCaps, userCaps) };
  } catch {
    return { kind: 'ok', capabilities: [] };
  }
}

async function cancelReminderAfterSend(
  record: PendingChangeRecord,
  reminderController: RunBackgroundMailSendPassOptions['reminderController'],
  notificationsAdapter: RunBackgroundMailSendPassOptions['notificationsAdapter'],
): Promise<void> {
  const payload = (record.payload ?? {}) as MailDraftSendPayload;
  const target = {
    pendingChangeId: record.id,
    localDraftId: extractLocalDraftId(payload),
    itemKey: record.itemKey,
  };
  try {
    if (reminderController) {
      await reminderController.cancelForQueuedEmail(target);
      return;
    }
    if (notificationsAdapter) {
      await cancelWaitingMailReminder(target, notificationsAdapter);
    }
  } catch {
    // Notification cancellation is best-effort and must never fail a completed send.
  }
}

/**
 * Executes a single background mail-send flush pass (ADR-0036 / #1089):
 * 1. Inspects queued `mail.draft.send` rows in `durable.db`.
 * 2. Strictly skips drafts carrying `calendar_invite` and leaves/transitions them
 *    in `waiting_user` without sending.
 * 3. Transitions any queued email `>= 24 hours` old to `waiting_user` without sending,
 *    preserving any recorded `serverDraftId` for manual re-confirmation.
 * 4. For eligible `< 24h` ordinary queued emails, safely refreshes credentials via
 *    `outpost-auth-store`'s serialized refresh (`authSession.refreshSession`), replays
 *    each eligible draft chain (`create`/`update` -> `send`) in FIFO order, and
 *    immediately cancels each sent email's ~2-hour local reminder notification.
 */
export async function runBackgroundMailSendPass(
  options: RunBackgroundMailSendPassOptions,
): Promise<BackgroundMailSendPassResult> {
  const baseUrl = normalizeInstanceUrl(options.instanceUrl);
  const {
    durableStore,
    stagingStore,
    authSession,
    fetchImpl = globalThis.fetch,
    protocolRevision = DEFAULT_MOBILE_PROTOCOL_REVISION,
    reminderController,
    notificationsAdapter,
    onAppTooOld,
    onTerminalAuthRejection,
    onQueueMutated,
  } = options;
  const clock: SyncClock = options.clock ?? createSystemSyncClock();
  const controller = new AbortController();
  const outerSignal = options.signal;
  const onOuterAbort = () => controller.abort();
  if (outerSignal?.aborted) {
    controller.abort();
  } else {
    outerSignal?.addEventListener('abort', onOuterAbort, { once: true });
  }

  const sentIds: string[] = [];
  const expiredIds: string[] = [];
  const skippedCalendarInviteIds: string[] = [];
  const waitingUserIds: string[] = [];
  const conflictIds: string[] = [];
  const failedIds: string[] = [];
  const retryableIds: string[] = [];
  let refreshedToken = false;
  let mutated = false;
  let haltedReason: BackgroundMailSendHaltReason = null;

  try {
    const allItems = await durableStore.listPendingChanges();
    const itemsByKey = new Map<string, PendingChangeRecord[]>();
    for (const item of allItems) {
      const list = itemsByKey.get(item.itemKey) ?? [];
      list.push(item);
      itemsByKey.set(item.itemKey, list);
    }

    const sendRecords = allItems.filter((item) => item.action === MAIL_PENDING_ACTIONS.DRAFT_SEND);
    if (sendRecords.length === 0) {
      return {
        taskResult: 'success',
        refreshedToken: false,
        sentIds,
        expiredIds,
        skippedCalendarInviteIds,
        waitingUserIds,
        conflictIds,
        failedIds,
        retryableIds,
        haltedReason: null,
      };
    }

    const eligibleSendRecords: PendingChangeRecord[] = [];
    for (const sendRecord of sendRecords) {
      if (sendRecord.status === 'failed' || sendRecord.status === 'conflict') {
        continue;
      }

      const chainForItem = itemsByKey.get(sendRecord.itemKey) ?? [sendRecord];
      const hasCalendarInvite = await isQueuedSendCalendarInvite(
        sendRecord,
        chainForItem,
        stagingStore,
      );

      if (hasCalendarInvite) {
        if (
          sendRecord.status !== 'waiting_user' ||
          sendRecord.lastErrorCode !==
            MAIL_QUEUE_ERROR_CODES.CALENDAR_INVITE_REQUIRES_FOREGROUND_CONFIRMATION
        ) {
          await durableStore.updatePendingChange(sendRecord.id, {
            status: 'waiting_user',
            lastErrorCode: MAIL_QUEUE_ERROR_CODES.CALENDAR_INVITE_REQUIRES_FOREGROUND_CONFIRMATION,
            lastError:
              'Emails with calendar invites never send automatically. Review and confirm while Outpost is open.',
            nextRetryAt: null,
            updatedAt: clock.nowIso(),
          });
          mutated = true;
        }
        skippedCalendarInviteIds.push(sendRecord.id);
        waitingUserIds.push(sendRecord.id);
        continue;
      }

      if (sendRecord.status === 'waiting_user') {
        waitingUserIds.push(sendRecord.id);
        continue;
      }

      if (isSendExpired24h(sendRecord, clock.now())) {
        await durableStore.updatePendingChange(sendRecord.id, {
          status: 'waiting_user',
          lastErrorCode: MAIL_QUEUE_ERROR_CODES.SEND_EXPIRED_24H,
          lastError:
            'This email has been waiting to send for over 24 hours. Review and confirm to send now.',
          nextRetryAt: null,
          updatedAt: clock.nowIso(),
        });
        mutated = true;
        expiredIds.push(sendRecord.id);
        waitingUserIds.push(sendRecord.id);
        continue;
      }

      eligibleSendRecords.push(sendRecord);
    }

    if (eligibleSendRecords.length === 0) {
      if (mutated) {
        await onQueueMutated?.();
      }
      return {
        taskResult: 'success',
        refreshedToken: false,
        sentIds,
        expiredIds,
        skippedCalendarInviteIds,
        waitingUserIds,
        conflictIds,
        failedIds,
        retryableIds,
        haltedReason: null,
      };
    }

    if (controller.signal.aborted) {
      return {
        taskResult: 'failed',
        refreshedToken: false,
        sentIds,
        expiredIds,
        skippedCalendarInviteIds,
        waitingUserIds,
        conflictIds,
        failedIds,
        retryableIds,
        haltedReason: 'aborted',
      };
    }

    // Safely refresh or validate tokens via outpost-auth-store's serialized refresh
    // before issuing any background mail HTTP requests.
    const refreshResult = await authSession.refreshSession({ force: false });
    if (refreshResult.status === 'app_too_old') {
      onAppTooOld?.(refreshResult);
      if (mutated) {
        await onQueueMutated?.();
      }
      return {
        taskResult: 'success',
        refreshedToken: false,
        sentIds,
        expiredIds,
        skippedCalendarInviteIds,
        waitingUserIds,
        conflictIds,
        failedIds,
        retryableIds,
        haltedReason: 'app_too_old',
      };
    }
    if (refreshResult.status === 'terminal_rejected') {
      await onTerminalAuthRejection?.(buildWipeEvent(baseUrl, authSession, refreshResult.reason));
      return {
        taskResult: 'success',
        refreshedToken: false,
        sentIds,
        expiredIds,
        skippedCalendarInviteIds,
        waitingUserIds,
        conflictIds,
        failedIds,
        retryableIds,
        haltedReason: 'terminal_rejected',
      };
    }
    if (refreshResult.status === 'transient_error') {
      if (mutated) {
        await onQueueMutated?.();
      }
      // Another refresh holds the sign-in lock: skip this pass, the next wakeup sends.
      const lockBusy = refreshResult.errorCode === AUTH_LOCK_TIMEOUT_ERROR_CODE;
      return {
        taskResult: lockBusy ? 'success' : 'failed',
        refreshedToken: false,
        sentIds,
        expiredIds,
        skippedCalendarInviteIds,
        waitingUserIds,
        conflictIds,
        failedIds,
        retryableIds,
        haltedReason: lockBusy ? 'auth_lock_busy' : 'transient_auth_error',
      };
    }

    let accessToken = refreshResult.accessToken;
    refreshedToken = true;

    // Resolve capabilities (falling back to /api/v1/meta + /api/v1/me/capabilities in
    // headless background wakeups when an eligible chain includes `mail.draft.create`).
    const getConfiguredCapabilities = (): readonly string[] => {
      if (options.getCapabilities) {
        return normalizeCapabilities(options.getCapabilities());
      }
      if (authSession.state.status === 'signed_in') {
        return normalizeCapabilities(authSession.state.capabilities);
      }
      return [];
    };

    let resolvedCapabilities = getConfiguredCapabilities();
    const needsCreateCapability = eligibleSendRecords.some((sendRecord) =>
      (itemsByKey.get(sendRecord.itemKey) ?? []).some(
        (item) =>
          item.action === MAIL_PENDING_ACTIONS.DRAFT_CREATE &&
          item.seq <= sendRecord.seq &&
          (item.status === 'pending' || item.status === 'in_flight'),
      ),
    );
    if (needsCreateCapability && resolvedCapabilities.length === 0) {
      const fetched = await fetchHeadlessCapabilities({
        baseUrl,
        accessToken,
        protocolRevision,
        fetchImpl,
        signal: controller.signal,
      });
      if (fetched.kind === 'app_too_old') {
        onAppTooOld?.(fetched.details);
        if (mutated) {
          await onQueueMutated?.();
        }
        return {
          taskResult: 'success',
          refreshedToken,
          sentIds,
          expiredIds,
          skippedCalendarInviteIds,
          waitingUserIds,
          conflictIds,
          failedIds,
          retryableIds,
          haltedReason: 'app_too_old',
        };
      }
      resolvedCapabilities = fetched.capabilities;
    }

    const registry = createPendingChangesRegistry();
    const unregisterMailRules = registerMailReplayRules(registry, {
      durableStore,
      stagingStore,
      getCapabilities: () => resolvedCapabilities,
      // Defense-in-depth: force `'background'` app state so calendar_invite drafts
      // can NEVER pass foreground confirmation checks during background execution.
      getAppState: () => 'background',
    });

    try {
      const processedItemKeys = new Set<string>();

      for (const sendRecord of eligibleSendRecords) {
        if (controller.signal.aborted) {
          haltedReason = 'aborted';
          break;
        }
        if (haltedReason !== null) {
          break;
        }
        if (processedItemKeys.has(sendRecord.itemKey)) {
          continue;
        }
        processedItemKeys.add(sendRecord.itemKey);

        const freshChain = await durableStore.listPendingChangesForItem(sendRecord.itemKey);
        const stepsToRun = freshChain.filter((item) => item.seq <= sendRecord.seq);

        for (const step of stepsToRun) {
          if (controller.signal.aborted) {
            haltedReason = 'aborted';
            break;
          }
          if (
            step.status === 'conflict' ||
            step.status === 'failed' ||
            step.status === 'waiting_user'
          ) {
            break;
          }

          // Re-check 24h window and calendar_invite guard right before executing DRAFT_SEND.
          if (step.action === MAIL_PENDING_ACTIONS.DRAFT_SEND) {
            if (await isQueuedSendCalendarInvite(step, freshChain, stagingStore)) {
              await durableStore.updatePendingChange(step.id, {
                status: 'waiting_user',
                lastErrorCode:
                  MAIL_QUEUE_ERROR_CODES.CALENDAR_INVITE_REQUIRES_FOREGROUND_CONFIRMATION,
                lastError:
                  'Emails with calendar invites never send automatically. Review and confirm while Outpost is open.',
                nextRetryAt: null,
                updatedAt: clock.nowIso(),
              });
              mutated = true;
              skippedCalendarInviteIds.push(step.id);
              waitingUserIds.push(step.id);
              break;
            }
            if (isSendExpired24h(step, clock.now())) {
              await durableStore.updatePendingChange(step.id, {
                status: 'waiting_user',
                lastErrorCode: MAIL_QUEUE_ERROR_CODES.SEND_EXPIRED_24H,
                lastError:
                  'This email has been waiting to send for over 24 hours. Review and confirm to send now.',
                nextRetryAt: null,
                updatedAt: clock.nowIso(),
              });
              mutated = true;
              expiredIds.push(step.id);
              waitingUserIds.push(step.id);
              break;
            }
          }

          const rule = registry.get(step.action);
          if (!rule) {
            break;
          }

          const attemptCount = step.attemptCount + 1;
          const inFlightRow = await durableStore.updatePendingChange(step.id, {
            status: 'in_flight',
            attemptCount,
            lastAttemptAt: clock.nowIso(),
            nextRetryAt: null,
            updatedAt: clock.nowIso(),
          });
          if (!inFlightRow) {
            break;
          }
          mutated = true;

          const runOnce = async (token: string): Promise<PendingReplayOutcome> => {
            try {
              return await rule.execute(
                buildReplayContext({
                  baseUrl,
                  record: inFlightRow,
                  accessToken: token,
                  protocolRevision,
                  signal: controller.signal,
                  fetchImpl,
                  clock,
                }),
              );
            } catch (error) {
              if (controller.signal.aborted || isAbortError(error)) {
                return { kind: 'retryable', message: 'Background task aborted', error };
              }
              return { kind: 'retryable', message: formatError(error), error };
            }
          };

          let outcome = await runOnce(accessToken);

          if (outcome.kind === 'unauthorized' && !controller.signal.aborted) {
            const retriedAuth = await authSession.refreshSession({
              force: true,
              staleAccessToken: accessToken,
            });
            if (retriedAuth.status === 'ok') {
              accessToken = retriedAuth.accessToken;
              outcome = await runOnce(accessToken);
            } else if (retriedAuth.status === 'app_too_old') {
              outcome = {
                kind: 'app_too_old',
                statusCode: 426,
                minMobileProtocolRevision: retriedAuth.minMobileProtocolRevision,
                serverVersion: retriedAuth.serverVersion,
              };
            } else if (retriedAuth.status === 'terminal_rejected') {
              outcome = {
                kind: 'terminal_revoked',
                reason: retriedAuth.reason === 'auth_revoked' ? 'auth_revoked' : 'refresh_rejected',
                message: 'Session refresh rejected',
              };
            } else {
              outcome = {
                kind: 'retryable',
                message: formatError(retriedAuth.error),
                error: retriedAuth.error,
              };
            }
          }

          if (controller.signal.aborted) {
            await durableStore.updatePendingChange(step.id, {
              status: 'pending',
              nextRetryAt: null,
              updatedAt: clock.nowIso(),
            });
            haltedReason = 'aborted';
            break;
          }

          switch (outcome.kind) {
            case 'succeeded': {
              await durableStore.removePendingChange(step.id);
              if (step.action === MAIL_PENDING_ACTIONS.DRAFT_SEND) {
                sentIds.push(step.id);
                await cancelReminderAfterSend(step, reminderController, notificationsAdapter);
              }
              break;
            }
            case 'waiting_user': {
              await durableStore.updatePendingChange(step.id, {
                status: 'waiting_user',
                lastError: outcome.message,
                lastErrorCode: outcome.code,
                nextRetryAt: null,
                updatedAt: clock.nowIso(),
              });
              waitingUserIds.push(step.id);
              if (outcome.code === MAIL_QUEUE_ERROR_CODES.SEND_EXPIRED_24H) {
                expiredIds.push(step.id);
              } else if (
                outcome.code ===
                MAIL_QUEUE_ERROR_CODES.CALENDAR_INVITE_REQUIRES_FOREGROUND_CONFIRMATION
              ) {
                skippedCalendarInviteIds.push(step.id);
              }
              break;
            }
            case 'conflict': {
              await durableStore.updatePendingChange(step.id, {
                status: 'conflict',
                lastError: outcome.message,
                lastErrorCode: outcome.code,
                nextRetryAt: null,
                updatedAt: clock.nowIso(),
              });
              conflictIds.push(step.id);
              break;
            }
            case 'permanent_failed': {
              await durableStore.updatePendingChange(step.id, {
                status: 'failed',
                lastError: outcome.message,
                lastErrorCode: outcome.code,
                nextRetryAt: null,
                updatedAt: clock.nowIso(),
              });
              failedIds.push(step.id);
              break;
            }
            case 'retryable':
            case 'unauthorized': {
              await durableStore.updatePendingChange(step.id, {
                status: 'pending',
                lastError: outcome.message ?? 'Retryable error',
                lastErrorCode:
                  outcome.kind === 'retryable' ? (outcome.code ?? null) : 'unauthorized',
                nextRetryAt: null,
                updatedAt: clock.nowIso(),
              });
              retryableIds.push(step.id);
              break;
            }
            case 'app_too_old': {
              await durableStore.updatePendingChange(step.id, {
                status: 'pending',
                nextRetryAt: null,
                updatedAt: clock.nowIso(),
              });
              haltedReason = 'app_too_old';
              onAppTooOld?.({
                minMobileProtocolRevision: outcome.minMobileProtocolRevision,
                serverVersion: outcome.serverVersion,
              });
              break;
            }
            case 'terminal_revoked': {
              haltedReason = 'terminal_rejected';
              await onTerminalAuthRejection?.(buildWipeEvent(baseUrl, authSession, outcome.reason));
              break;
            }
          }

          if (outcome.kind !== 'succeeded') {
            break;
          }
        }
      }
    } finally {
      unregisterMailRules();
    }

    if (mutated) {
      await onQueueMutated?.();
    }

    const failed = retryableIds.length > 0 || haltedReason === 'aborted';
    return {
      taskResult: failed ? 'failed' : 'success',
      refreshedToken,
      sentIds,
      expiredIds,
      skippedCalendarInviteIds,
      waitingUserIds,
      conflictIds,
      failedIds,
      retryableIds,
      haltedReason,
    };
  } finally {
    outerSignal?.removeEventListener('abort', onOuterAbort);
  }
}

/**
 * Creates a lazy adapter over `expo-task-manager` and Outpost's native
 * `outpost-background-refresh` scheduler (iOS `BGAppRefreshTask` +
 * `BGProcessingTask`; Android `PeriodicWorkRequest`).
 * Keeps module imports dynamic by default so Node integration tests stay
 * native-free; accepts optional pre-loaded native modules for synchronous
 * bundle-startup `defineTask`.
 */
export function createExpoBackgroundMailTaskAdapter(options?: {
  readonly taskManager?: ExpoTaskManagerLike | null;
  readonly backgroundTask?: OutpostBackgroundRefreshLike | null;
}): BackgroundMailSendTaskAdapter {
  let taskManagerPromise: Promise<ExpoTaskManagerLike | null> | null = options?.taskManager
    ? Promise.resolve(options.taskManager)
    : null;
  let backgroundTaskPromise: Promise<OutpostBackgroundRefreshLike | null> | null =
    options?.backgroundTask ? Promise.resolve(options.backgroundTask) : null;
  let syncDefined = false;

  const loadTaskManager = () => {
    if (!taskManagerPromise) {
      taskManagerPromise = import('expo-task-manager')
        .then((mod) => mod as unknown as ExpoTaskManagerLike)
        .catch(() => null);
    }
    return taskManagerPromise;
  };

  const loadBackgroundTask = () => {
    if (!backgroundTaskPromise) {
      backgroundTaskPromise = import('../../modules/outpost-background-refresh/src')
        .then((mod) => mod as unknown as OutpostBackgroundRefreshLike)
        .catch(() => null);
    }
    return backgroundTaskPromise;
  };

  return {
    defineTask(
      taskName: string,
      executor: (body?: BackgroundTaskExecutionBody) => Promise<number>,
    ): void {
      if (options?.taskManager) {
        if (!options.taskManager.isTaskDefined(taskName)) {
          options.taskManager.defineTask(taskName, executor);
        }
        syncDefined = true;
        return;
      }
      syncDefined = true;
      void loadTaskManager().then((tm) => {
        if (tm && !tm.isTaskDefined(taskName)) {
          tm.defineTask(taskName, executor);
        }
      });
    },

    isTaskDefined(taskName: string): boolean {
      if (options?.taskManager) {
        return options.taskManager.isTaskDefined(taskName);
      }
      return syncDefined;
    },

    async getStatusAsync(): Promise<number> {
      const bg = await loadBackgroundTask();
      if (!bg || typeof bg.getStatusAsync !== 'function') {
        return BACKGROUND_TASK_STATUS.Restricted;
      }
      try {
        return await bg.getStatusAsync();
      } catch {
        return BACKGROUND_TASK_STATUS.Restricted;
      }
    },

    async isTaskRegisteredAsync(taskName: string): Promise<boolean> {
      const tm = await loadTaskManager();
      if (!tm || typeof tm.isTaskRegisteredAsync !== 'function') {
        return false;
      }
      try {
        return await tm.isTaskRegisteredAsync(taskName);
      } catch {
        return false;
      }
    },

    async getTaskOptionsAsync(taskName: string): Promise<BackgroundTaskRegisterOptions | null> {
      const tm = await loadTaskManager();
      if (!tm || typeof tm.getTaskOptionsAsync !== 'function') {
        return null;
      }
      try {
        return (await tm.getTaskOptionsAsync(taskName)) ?? null;
      } catch {
        return null;
      }
    },

    async registerTaskAsync(
      taskName: string,
      taskOptions?: BackgroundTaskRegisterOptions,
    ): Promise<void> {
      const bg = await loadBackgroundTask();
      if (!bg || typeof bg.registerTaskAsync !== 'function') {
        return;
      }
      await bg.registerTaskAsync(taskName, taskOptions);
    },

    async unregisterTaskAsync(taskName: string): Promise<void> {
      const bg = await loadBackgroundTask();
      if (!bg || typeof bg.unregisterTaskAsync !== 'function') {
        return;
      }
      await bg.unregisterTaskAsync(taskName);
    },

    addExpirationListener(listener: (event?: BackgroundTaskExpirationEvent) => void): {
      remove(): void;
    } {
      if (options?.backgroundTask?.addExpirationListener) {
        try {
          return options.backgroundTask.addExpirationListener(listener);
        } catch {
          return { remove: () => undefined };
        }
      }
      let removed = false;
      let inner: { remove(): void } | null = null;
      void loadBackgroundTask().then((bg) => {
        if (removed || !bg?.addExpirationListener) {
          return;
        }
        try {
          inner = bg.addExpirationListener(listener);
        } catch {
          inner = null;
        }
      });
      return {
        remove: () => {
          removed = true;
          inner?.remove();
          inner = null;
        },
      };
    },
  };
}

export const createOutpostBackgroundRefreshTaskAdapter = createExpoBackgroundMailTaskAdapter;

export interface RunUnifiedBackgroundRefreshOptions {
  readonly mailSendOptions: RunBackgroundMailSendPassOptions;
  readonly extraSteps?: Omit<BackgroundRefreshStepHandlers, 'mail_send'>;
  readonly trigger?: BackgroundRefreshTrigger;
  readonly isForeground?: () => boolean;
  readonly onDeferToForeground?: () => void | Promise<void>;
  readonly readConditions?: () => Promise<BackgroundRefreshConditions>;
  readonly signal?: AbortSignal;
}

/**
 * One background wakeup: foreground deferral, battery/network guards and the
 * 3-second sign-in lock, then catch-up, prefetch and the safe flush (when
 * provided), then the existing 24-hour queued-mail send pass.
 */
export async function runUnifiedBackgroundRefresh(
  options: RunUnifiedBackgroundRefreshOptions,
): Promise<BackgroundRefreshResult> {
  const mail = options.mailSendOptions;
  const baseUrl = normalizeInstanceUrl(mail.instanceUrl);
  return runBackgroundRefresh({
    authSession: mail.authSession,
    trigger: options.trigger,
    isForeground: options.isForeground,
    onDeferToForeground: options.onDeferToForeground,
    readConditions: options.readConditions,
    signal: options.signal,
    onAppTooOld: mail.onAppTooOld,
    onTerminalAuthRejection: async (reason) => {
      await mail.onTerminalAuthRejection?.(buildWipeEvent(baseUrl, mail.authSession, reason));
    },
    steps: {
      ...options.extraSteps,
      mail_send: async ({ signal, authSession }) => {
        const pass = await runBackgroundMailSendPass({ ...mail, authSession, signal });
        return pass.taskResult;
      },
    },
  });
}

export interface RunPushNewMailBackgroundWakeOptions {
  readonly wake: PushNewMailWakePayload;
  readonly authSession: BackgroundAuthSession;
  readonly runWake: (context: PushNewMailWakeStepContext) => Promise<void | 'success' | 'failed'>;
  readonly isForeground?: () => boolean;
  readonly onDeferToForeground?: () => void | Promise<void>;
  readonly readConditions?: () => Promise<BackgroundRefreshConditions>;
  readonly signal?: AbortSignal;
  readonly lockTimeoutMs?: number;
  readonly onAppTooOld?: (details: AppTooOldDetails) => void;
  readonly onTerminalAuthRejection?: (reason: TerminalWipeReason) => void | Promise<void>;
}

export type PushNewMailWakeSkipReason =
  | 'foreground_active'
  | 'offline'
  | 'signed_out'
  | 'auth_lock_busy'
  | 'app_too_old'
  | 'terminal_rejected'
  | 'transient_auth_error'
  | 'aborted';

export interface RunPushNewMailBackgroundWakeResult {
  readonly taskResult: 'success' | 'failed';
  readonly skippedReason: PushNewMailWakeSkipReason | null;
}

/**
 * Guards and executes one visible-push piggyback background wake (`mail`,
 * `mail_followup`, `calendar_reminder`, or `task_reminder` per `ADR-0026`,
 * `ADR-0036`, `ADR-0040`):
 * - Defers immediately to foreground sync if the app is already open.
 * - Skips cleanly when offline or signed out.
 * - Honors the 3-second shared auth-refresh lock (`BACKGROUND_REFRESH_LOCK_TIMEOUT_MS`),
 *   skipping cleanly (`auth_lock_busy`) if the NSE or foreground app holds the lock.
 * - Runs targeted reference-resolution + item warming + delta catch-up without
 *   running unrelated periodic backfill or 20-minute `sweep` cooldown logic,
 *   and with zero extra silent pushes.
 */
export async function runPushNewMailBackgroundWake(
  options: RunPushNewMailBackgroundWakeOptions,
): Promise<RunPushNewMailBackgroundWakeResult> {
  const lockTimeoutMs = options.lockTimeoutMs ?? BACKGROUND_REFRESH_LOCK_TIMEOUT_MS;
  const controller = new AbortController();
  const outer = options.signal;
  const onOuterAbort = () => controller.abort();
  if (outer?.aborted) {
    controller.abort();
  } else {
    outer?.addEventListener('abort', onOuterAbort, { once: true });
  }

  const isForeground = () => Boolean(options.isForeground?.());

  try {
    if (controller.signal.aborted) {
      return { taskResult: 'failed', skippedReason: 'aborted' };
    }
    if (isForeground()) {
      try {
        await options.onDeferToForeground?.();
      } catch {
        // Best-effort foreground deferral never fails the background wake.
      }
      return { taskResult: 'success', skippedReason: 'foreground_active' };
    }

    if (options.readConditions) {
      const conditions = await options.readConditions().catch(() => null);
      if (conditions?.networkConnected === false) {
        return { taskResult: 'success', skippedReason: 'offline' };
      }
    }

    if (options.authSession.state.status !== 'signed_in') {
      return { taskResult: 'success', skippedReason: 'signed_out' };
    }

    const refresh = await options.authSession.refreshSession({ force: false, lockTimeoutMs });
    if (refresh.status === 'transient_error') {
      if (refresh.errorCode === AUTH_LOCK_TIMEOUT_ERROR_CODE) {
        return { taskResult: 'success', skippedReason: 'auth_lock_busy' };
      }
      return { taskResult: 'failed', skippedReason: 'transient_auth_error' };
    }
    if (refresh.status === 'app_too_old') {
      options.onAppTooOld?.(refresh);
      return { taskResult: 'success', skippedReason: 'app_too_old' };
    }
    if (refresh.status === 'terminal_rejected') {
      await options.onTerminalAuthRejection?.(refresh.reason);
      return { taskResult: 'success', skippedReason: 'terminal_rejected' };
    }

    if (controller.signal.aborted) {
      return { taskResult: 'failed', skippedReason: 'aborted' };
    }
    if (isForeground()) {
      try {
        await options.onDeferToForeground?.();
      } catch {
        // Best-effort foreground deferral never fails the background wake.
      }
      return { taskResult: 'success', skippedReason: 'foreground_active' };
    }

    const boundedAuthSession: BackgroundAuthSession = {
      get state() {
        return options.authSession.state;
      },
      getAccessToken: () => options.authSession.getAccessToken(),
      refreshSession: (refreshOptions?: RefreshSessionOptions) =>
        options.authSession.refreshSession({ ...refreshOptions, lockTimeoutMs }),
    };

    const outcome = await options.runWake({
      signal: controller.signal,
      authSession: boundedAuthSession,
      wake: options.wake,
      isForeground,
    });

    if (controller.signal.aborted) {
      return { taskResult: 'failed', skippedReason: 'aborted' };
    }
    if (isForeground()) {
      return { taskResult: 'success', skippedReason: 'foreground_active' };
    }
    return {
      taskResult: outcome === 'failed' ? 'failed' : 'success',
      skippedReason: null,
    };
  } catch {
    return {
      taskResult: 'failed',
      skippedReason: controller.signal.aborted ? 'aborted' : null,
    };
  } finally {
    outer?.removeEventListener('abort', onOuterAbort);
  }
}

export interface DefineBackgroundMailSendTaskOptions {
  readonly adapter?: BackgroundMailSendTaskAdapter;
  readonly notificationsAdapter?: WaitingReminderNotificationsAdapter;
  readonly taskName?: string;
  /**
   * Task executor invoked when the OS triggers the background refresh & mail-send task
   * (wired by `core/runtime-live` to `MobileWorkspaceRuntime.runBackgroundWake(...)`
   * without `queue/` importing `runtime/`).
   */
  readonly executor: (body?: BackgroundTaskExecutionBody) => Promise<number>;
}

/**
 * Defines the `expo-task-manager` background refresh & mail-send task executor.
 * Must be called synchronously in module global scope on iOS/Android startup so
 * headless background wakeups find the task already defined.
 */
export function defineBackgroundMailSendTask(
  options: DefineBackgroundMailSendTaskOptions,
): void {
  const adapter = options.adapter ?? createExpoBackgroundMailTaskAdapter();
  const taskName = options.taskName ?? BACKGROUND_MAIL_SEND_TASK_NAME;

  if (adapter.isTaskDefined(taskName)) {
    return;
  }

  adapter.defineTask(taskName, options.executor);
}

export interface UnregisterBackgroundMailSendTaskOptions {
  readonly adapter?: BackgroundMailSendTaskAdapter;
  readonly taskName?: string;
}

/**
 * Unregisters the background mail-send task (invoked on sign-out / terminal device wipe).
 */
export async function unregisterBackgroundMailSendTask(
  options: UnregisterBackgroundMailSendTaskOptions = {},
): Promise<void> {
  const adapter = options.adapter ?? createExpoBackgroundMailTaskAdapter();
  const taskName = options.taskName ?? BACKGROUND_MAIL_SEND_TASK_NAME;

  if (!(await adapter.isTaskRegisteredAsync(taskName))) {
    return;
  }
  await adapter.unregisterTaskAsync(taskName);
}
