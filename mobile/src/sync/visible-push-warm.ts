import { parseLatestSeq, type OutpostApiClient } from '@outpost/api-client';
import type { QueryClient, QueryKey } from '@tanstack/react-query';

import type { CapabilitySource } from '../auth/capabilities';
import type { AppTooOldDetails } from '../core/contracts';
import { parseAppTooOldResponse } from '../core/http';
import {
  DEFAULT_APP_PREFERENCES,
  type MobileAppStores,
  type SessionTeardownCallback,
} from '../core/runtime/app-stores';
import type { PushWakeEventType } from '../queue/background-refresh';
import type { CacheStore } from '../storage/cache-db';
import { createDiskFullGuard, type DiskFullGuard } from '../storage/disk-full';
import { createMobileAppStores } from '../stores';

import {
  reconcileCalendarBulkCacheForSyncChanges,
  runPushCalendarReminderPrefetch,
  type PushCalendarReminderPrefetchResult,
} from './calendar-background-prefetch';
import type { DeltaCatchUpResult } from './catch-up';
import { reconcileMailBulkCacheForSyncChanges } from './invalidation';
import {
  runPushMailFollowUpPrefetch,
  runPushNewMailPrefetch,
  type PushMailFollowUpPrefetchResult,
  type PushNewMailPrefetchResult,
} from './mail-background-prefetch';
import {
  runPushTaskReminderPrefetch,
  type PushTaskReminderPrefetchResult,
} from './tasks-background-prefetch';
import type { SyncChangeItem } from './types';

export type VisiblePushWarmStatus =
  | 'completed'
  | 'deferred_foreground'
  | 'not_found'
  | 'unauthorized'
  | 'terminal_rejected'
  | 'signed_out'
  | 'app_too_old'
  | 'disk_full'
  | 'aborted'
  | 'failed';

export interface RunVisiblePushWarmPrefetchOptions {
  readonly eventType: PushWakeEventType;
  readonly reference: string;
  readonly apiClient: OutpostApiClient;
  readonly cacheStore: CacheStore;
  /** Session read-through stores (always passed by live runtime; optional until #1703 migrates legacy integration tests). */
  readonly stores?: MobileAppStores;
  readonly queryClient?: QueryClient;
  readonly instanceUrl?: string | null;
  readonly getAccessToken?: () => Promise<string | null | undefined> | string | null | undefined;
  readonly fetchImpl?: typeof fetch;
  readonly protocolRevision?: number;
  readonly capabilities?: CapabilitySource;
  readonly timezone?: string | null;
  readonly isGrouped?: boolean;
  readonly signal?: AbortSignal;
  readonly now?: () => number;
  readonly diskFullGuard?: DiskFullGuard;
  readonly isForeground?: () => boolean;
  readonly onPersistQueryKey?: (queryKey: QueryKey) => Promise<void>;
  readonly onAppTooOld?: (details: AppTooOldDetails) => void;
  /**
   * Live-runtime delta catch-up runner (e.g. `runDeltaCatchUp` with the full
   * `syncInvalidationRegistry`). Runs before warming the referenced item so
   * tombstones reconcile and `sync_cursor` advances without immediately
   * invalidating the freshly warmed target.
   */
  readonly runDeltaCatchUp?: () => Promise<DeltaCatchUpResult | void>;
  /**
   * When `true` and `runDeltaCatchUp` is omitted (headless cold wake), reads
   * `GET /api/v1/sync/changes?since=<cursor>&pillars=<pillar>` and reconciles
   * bulk-cache tombstones/updates for the target pillar WITHOUT advancing the
   * global `sync_cursor`, so live Notes/Drive handlers still see their deltas
   * on next open (`ADR-0036`).
   */
  readonly reconcileHeadlessPillarDelta?: boolean;
}

export interface VisiblePushWarmResult {
  readonly status: VisiblePushWarmStatus;
  readonly eventType: PushWakeEventType;
  readonly reference: string;
  readonly deltaCatchUpRan: boolean;
  readonly deltaChangesApplied: number;
  readonly mail?: PushNewMailPrefetchResult;
  readonly mailFollowUp?: PushMailFollowUpPrefetchResult;
  readonly calendar?: PushCalendarReminderPrefetchResult;
  readonly task?: PushTaskReminderPrefetchResult;
}

function pillarForPushEventType(eventType: PushWakeEventType): 'mail' | 'calendar' | 'tasks' {
  switch (eventType) {
    case 'mail':
    case 'mail_followup':
      return 'mail';
    case 'calendar_reminder':
      return 'calendar';
    case 'task_reminder':
      return 'tasks';
  }
}

const MAX_HEADLESS_DELTA_PAGES = 5;

async function runHeadlessPillarDeltaReconcile(options: {
  readonly eventType: PushWakeEventType;
  readonly apiClient: OutpostApiClient;
  readonly cacheStore: CacheStore;
  readonly stores: Pick<MobileAppStores, 'reconcileSyncChanges'>;
  readonly diskFullGuard: DiskFullGuard;
  readonly signal?: AbortSignal;
  readonly isForeground?: () => boolean;
  readonly onAppTooOld?: (details: AppTooOldDetails) => void;
}): Promise<
  | { readonly kind: 'ok'; readonly ran: boolean; readonly changesApplied: number }
  | { readonly kind: 'app_too_old' }
  | { readonly kind: 'unauthorized' }
> {
  const {
    eventType,
    apiClient,
    cacheStore,
    stores,
    diskFullGuard,
    signal,
    isForeground,
    onAppTooOld,
  } = options;
  if (signal?.aborted || isForeground?.() || diskFullGuard.isDiskFull()) {
    return { kind: 'ok', ran: false, changesApplied: 0 };
  }
  if (typeof cacheStore.getSyncCursor !== 'function') {
    return { kind: 'ok', ran: false, changesApplied: 0 };
  }

  const stored = await cacheStore.getSyncCursor().catch(() => null);
  let localSince = stored ? parseLatestSeq(stored.lastSeq) : undefined;
  if (localSince === undefined || localSince > BigInt(Number.MAX_SAFE_INTEGER)) {
    return { kind: 'ok', ran: false, changesApplied: 0 };
  }

  const pillar = pillarForPushEventType(eventType);
  let ranAny = false;
  let totalChangesApplied = 0;

  try {
    for (let page = 0; page < MAX_HEADLESS_DELTA_PAGES; page += 1) {
      if (
        signal?.aborted ||
        isForeground?.() ||
        diskFullGuard.isDiskFull() ||
        localSince > BigInt(Number.MAX_SAFE_INTEGER)
      ) {
        break;
      }

      const expectedGeneration =
        typeof cacheStore.getRebuildGeneration === 'function'
          ? cacheStore.getRebuildGeneration()
          : undefined;
      const res = await apiClient.GET('/api/v1/sync/changes', {
        params: {
          query: {
            since: Number(localSince),
            limit: 200,
            pillars: pillar,
          },
        },
        signal,
      });
      if (signal?.aborted || isForeground?.()) {
        break;
      }
      if (res.response.status === 426) {
        const details = await parseAppTooOldResponse(res.response);
        onAppTooOld?.(details);
        return { kind: 'app_too_old' };
      }
      if (res.response.status === 401) {
        return { kind: 'unauthorized' };
      }
      if (!res.response.ok || !res.data) {
        // 410 cursor_expired or transient error: let the live runtime handle rebuild
        // on next foreground open, and still warm the exact referenced item now.
        break;
      }

      ranAny = true;
      const rawItems = (res.data.items ?? []) as readonly SyncChangeItem[];
      if (
        rawItems.length > 0 &&
        !signal?.aborted &&
        !isForeground?.() &&
        !diskFullGuard.isDiskFull()
      ) {
        const reconcileRes = await stores.reconcileSyncChanges(rawItems, {
          signal,
          diskFullGuard,
          ...(expectedGeneration !== undefined ? { expectedGeneration } : {}),
        });
        if (!reconcileRes.ok || diskFullGuard.isDiskFull()) {
          break;
        }
        totalChangesApplied += rawItems.length;
      }

      if (!res.data.has_more || rawItems.length === 0) {
        break;
      }
      const rawLastSeq = rawItems[rawItems.length - 1]?.seq;
      const lastSeq = rawLastSeq !== undefined ? parseLatestSeq(String(rawLastSeq)) : undefined;
      if (lastSeq === undefined || lastSeq <= localSince) {
        break;
      }
      // Advance ONLY the local loop cursor (never persisting global `sync_cursor`
      // in headless mode so live Notes/Drive handlers never miss their deltas).
      localSince = lastSeq;
    }

    return { kind: 'ok', ran: ranAny, changesApplied: totalChangesApplied };
  } catch {
    return { kind: 'ok', ran: ranAny, changesApplied: totalChangesApplied };
  }
}

function createFallbackVisiblePushStores(options: RunVisiblePushWarmPrefetchOptions): {
  readonly stores: MobileAppStores;
  readonly dispose: () => Promise<void>;
} {
  const teardowns = new Set<SessionTeardownCallback>();
  const stores = createMobileAppStores(
    {
      scope: { instanceUrl: options.instanceUrl ?? '', familyId: '', userId: '' },
      storage: { cache: options.cacheStore },
      apiClient: options.apiClient,
      backgroundApiClient: options.apiClient,
      getCapabilities: () => options.capabilities ?? [],
      httpTransport: {
        instanceUrl: options.instanceUrl ?? '',
        getAccessToken: options.getAccessToken ?? (() => null),
        fetchImpl: options.fetchImpl ?? globalThis.fetch,
        protocolRevision: options.protocolRevision ?? 1,
      },
      createDiskFullGuard: (guardOptions) => createDiskFullGuard(guardOptions),
      getPreferences: async () => DEFAULT_APP_PREFERENCES,
      registerSessionTeardown: (fn) => {
        teardowns.add(fn);
        return () => {
          teardowns.delete(fn);
        };
      },
    },
    {
      legacyBulkReconcilers: {
        mail: (cache, changes, reconcileOpts) =>
          reconcileMailBulkCacheForSyncChanges(cache, changes, reconcileOpts),
        calendar: (cache, changes, reconcileOpts) =>
          reconcileCalendarBulkCacheForSyncChanges(cache, changes, reconcileOpts),
      },
    },
  );
  return {
    stores,
    dispose: async () => {
      for (const fn of teardowns) {
        await Promise.resolve(fn()).catch(() => undefined);
      }
    },
  };
}

/**
 * Unified cross-App visible-push piggyback cache warmer (`#1407`, `ADR-0026`, `ADR-0040`).
 * Runs delta catch-up (live runtime) or non-advancing pillar delta reconciliation (headless),
 * then warms the referenced item plus immediate pillar context for `mail`, `mail_followup`,
 * `calendar_reminder`, and `task_reminder` with zero extra silent pushes.
 */
export async function runVisiblePushWarmPrefetch(
  options: RunVisiblePushWarmPrefetchOptions,
): Promise<VisiblePushWarmResult> {
  const { eventType, signal, isForeground } = options;
  const reference = options.reference.trim();
  const diskFullGuard = options.diskFullGuard ?? createDiskFullGuard();

  const makeEarly = (
    status: VisiblePushWarmStatus,
    deltaCatchUpRan = false,
    deltaChangesApplied = 0,
  ): VisiblePushWarmResult => ({
    status,
    eventType,
    reference,
    deltaCatchUpRan,
    deltaChangesApplied,
  });

  if (isForeground?.()) {
    return makeEarly('deferred_foreground');
  }
  if (signal?.aborted) {
    return makeEarly('aborted');
  }
  if (diskFullGuard.isDiskFull()) {
    return makeEarly('disk_full');
  }

  const fallbackStores = options.stores ? null : createFallbackVisiblePushStores(options);
  const activeStores = options.stores ?? fallbackStores!.stores;

  try {
    let deltaCatchUpRan = false;
    let deltaChangesApplied = 0;

    if (options.runDeltaCatchUp) {
      try {
        const deltaRes = await options.runDeltaCatchUp();
        if (deltaRes) {
          if (deltaRes.status === 'app_too_old') {
            return makeEarly('app_too_old');
          }
          if (deltaRes.status === 'terminal_rejected') {
            return makeEarly('terminal_rejected');
          }
          if (deltaRes.status === 'signed_out') {
            return makeEarly('signed_out');
          }
          if (deltaRes.status === 'aborted') {
            return makeEarly('aborted');
          }
          if (deltaRes.status === 'caught_up') {
            deltaCatchUpRan = true;
            deltaChangesApplied = deltaRes.changesApplied;
          } else if (deltaRes.status === 'rebuilt') {
            deltaCatchUpRan = true;
          }
        } else {
          deltaCatchUpRan = true;
        }
      } catch {
        // Best-effort delta catch-up never blocks warming the referenced push item.
      }
    } else if (options.reconcileHeadlessPillarDelta) {
      const headlessDelta = await runHeadlessPillarDeltaReconcile({
        eventType,
        apiClient: options.apiClient,
        cacheStore: options.cacheStore,
        stores: activeStores,
        diskFullGuard,
        signal,
        isForeground,
        onAppTooOld: options.onAppTooOld,
      });
      if (headlessDelta.kind === 'app_too_old') {
        return makeEarly('app_too_old');
      }
      if (headlessDelta.kind === 'unauthorized') {
        return makeEarly('unauthorized');
      }
      deltaCatchUpRan = headlessDelta.ran;
      deltaChangesApplied = headlessDelta.changesApplied;
    }

    if (isForeground?.()) {
      return makeEarly('deferred_foreground', deltaCatchUpRan, deltaChangesApplied);
    }
    if (signal?.aborted) {
      return makeEarly('aborted', deltaCatchUpRan, deltaChangesApplied);
    }
    if (diskFullGuard.isDiskFull()) {
      return makeEarly('disk_full', deltaCatchUpRan, deltaChangesApplied);
    }

    switch (eventType) {
      case 'mail': {
        const mail = await runPushNewMailPrefetch({
          reference,
          apiClient: options.apiClient,
          cacheStore: options.cacheStore,
          queryClient: options.queryClient,
          instanceUrl: options.instanceUrl,
          getAccessToken: options.getAccessToken,
          fetchImpl: options.fetchImpl,
          protocolRevision: options.protocolRevision,
          signal,
          now: options.now,
          diskFullGuard,
          isGrouped: options.isGrouped,
          capabilities: options.capabilities,
          isForeground,
          onPersistQueryKey: options.onPersistQueryKey,
          onAppTooOld: options.onAppTooOld,
        });
        return {
          status: mail.status,
          eventType,
          reference,
          deltaCatchUpRan,
          deltaChangesApplied,
          mail,
        };
      }

      case 'mail_followup': {
        const mailFollowUp = await runPushMailFollowUpPrefetch({
          reference,
          apiClient: options.apiClient,
          cacheStore: options.cacheStore,
          queryClient: options.queryClient,
          instanceUrl: options.instanceUrl,
          getAccessToken: options.getAccessToken,
          fetchImpl: options.fetchImpl,
          protocolRevision: options.protocolRevision,
          signal,
          now: options.now,
          diskFullGuard,
          isGrouped: options.isGrouped,
          capabilities: options.capabilities,
          isForeground,
          onPersistQueryKey: options.onPersistQueryKey,
          onAppTooOld: options.onAppTooOld,
        });
        return {
          status: mailFollowUp.status,
          eventType,
          reference,
          deltaCatchUpRan,
          deltaChangesApplied,
          mailFollowUp,
        };
      }

      case 'calendar_reminder': {
        const calendar = await runPushCalendarReminderPrefetch({
          reference,
          apiClient: options.apiClient,
          cacheStore: options.cacheStore,
          queryClient: options.queryClient,
          capabilities: options.capabilities,
          timezone: options.timezone,
          signal,
          now: options.now,
          diskFullGuard,
          isForeground,
          onPersistQueryKey: options.onPersistQueryKey,
          onAppTooOld: options.onAppTooOld,
        });
        return {
          status: calendar.status,
          eventType,
          reference,
          deltaCatchUpRan,
          deltaChangesApplied,
          calendar,
        };
      }

      case 'task_reminder': {
        const task = await runPushTaskReminderPrefetch({
          stores: activeStores,
          reference,
          queryClient: options.queryClient,
          timezone: options.timezone,
          signal,
          now: options.now,
          diskFullGuard,
          isForeground,
          onPersistQueryKey: options.onPersistQueryKey,
          onAppTooOld: options.onAppTooOld,
        });
        const status: VisiblePushWarmStatus =
          task.status === 'stale_generation' ? 'aborted' : task.status;
        return {
          status,
          eventType,
          reference,
          deltaCatchUpRan,
          deltaChangesApplied,
          task,
        };
      }
    }
  } finally {
    await fallbackStores?.dispose();
  }
}
