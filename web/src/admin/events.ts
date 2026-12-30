import type { QueryClient } from '@tanstack/react-query';
import type { EventSourceMessage } from 'eventsource-parser/stream';
import type { components } from '../api/schema';
import {
  defaultCreateBroadcastChannel,
  type BroadcastChannelFactory,
  type BroadcastChannelLike,
} from '../lib/broadcast-channel';
import { workspaceSessionHost } from '../session/host';
import { adminMobilePushKey, type AdminMobilePushStatus } from './mobile-push-queries';
import {
  adminInstanceUsageKey,
  applyAdminInstanceUsagePatch,
  hasActiveAdminStorageDetailsView,
} from './storage-queries';
import {
  createEventStreamConnector,
  startEventStream,
  type ConnectionStatus,
  type EventStreamConnect,
  type EventStreamListener,
  type EventStreamOpenInfo,
  type StreamEndReason,
} from '../realtime/events';

export type AdminLogEntry = components['schemas']['LogEntry'];

export interface AdminAIIndexSummary {
  id: number;
  model: string;
  dimensions: number;
  status: string;
  chunk_count: number;
  item_count: number;
  approx_vector_bytes: number;
}

export interface AdminAIBackfillStatus {
  job_id?: string;
  status: string;
  index_id?: number;
  current_kind?: string;
  completed_kinds?: string[] | null;
  processed: number;
  embedded: number;
  skipped: number;
  failed: number;
  total_eligible?: number;
}

export interface AdminAIDownloadStatus {
  job_id?: string;
  model_id: string;
  stage: string;
  bytes_downloaded: number;
  total_bytes: number;
  error?: string;
}

/**
 * Payload emitted on the `ai.status` Admin SSE event (`/api/v1/admin/events`).
 * Mirrors `internal/adminstream.AIStatusEvent` (documented on the stream
 * without expanding the v1.0.0 `AdminEventEnvelope` `oneOf`, matching `backup.updated`).
 */
export interface AdminAIStatusEvent {
  reason: string;
  mode?: string;
  state?: string;
  model?: string;
  error?: string;
  error_code?: string;
  active_index?: AdminAIIndexSummary;
  building_index?: AdminAIIndexSummary;
  backfill?: AdminAIBackfillStatus;
  download?: AdminAIDownloadStatus;
  updated_at: string;
}

/**
 * Payload emitted on the `storage.usage_changed` Admin SSE event
 * (`/api/v1/admin/events`). Mirrors `internal/adminstream.AdminStorageUsageChangedEvent`.
 */
export interface AdminStorageUsageChangedEvent {
  total_bytes: number;
  warning_workspaces: number;
  exceeded_workspaces: number;
  user_ids?: string[];
  policy_changed?: boolean;
}

export type AdminEventStreamListener = EventStreamListener;

export const ADMIN_AI_STATUS_EVENT = 'ai.status' as const;
export const ADMIN_MOBILE_PUSH_UPDATED_EVENT = 'mobile_push.updated' as const;
export const ADMIN_STORAGE_USAGE_CHANGED_EVENT = 'storage.usage_changed' as const;

export const connectAdminEvents: EventStreamConnect = createEventStreamConnector({
  url: '/api/v1/admin/events',
  unavailableMessage: 'Admin event stream unavailable',
  sendLastEventID: false,
});

/**
 * Filtered Admin SSE connector subscribing ONLY to lightweight operational
 * events (`storage.usage_changed`, `mobile_push.updated`). Prevents the Go
 * server from building 1-minute `system.overview` snapshots or streaming logs
 * while an Admin is on normal Workspace routes.
 */
export const connectAdminOperationalEvents: EventStreamConnect = createEventStreamConnector({
  url: `/api/v1/admin/events?events=${ADMIN_STORAGE_USAGE_CHANGED_EVENT},${ADMIN_MOBILE_PUSH_UPDATED_EVENT}`,
  unavailableMessage: 'Admin operational event stream unavailable',
  sendLastEventID: false,
});

export function adminOperationalChannelName(adminID: string): string {
  return `outpost:admin-events:${adminID}`;
}

interface SharedAdminStreamState {
  listeners: Set<AdminEventStreamListener>;
  stop: () => void;
  status: ConnectionStatus;
  hasOpened: boolean;
}

let sharedAdminStream: SharedAdminStreamState | null = null;

function subscribeSharedAdminEventStream(listener: AdminEventStreamListener): () => void {
  if (!sharedAdminStream) {
    const listeners = new Set<AdminEventStreamListener>();
    const state: SharedAdminStreamState = {
      listeners,
      stop: () => {},
      status: 'connecting',
      hasOpened: false,
    };
    sharedAdminStream = state;
    state.stop = startEventStream(connectAdminEvents, {
      status(next: ConnectionStatus) {
        state.status = next;
        for (const sub of [...listeners]) {
          if (listeners.has(sub)) sub.status(next);
        }
      },
      opened(reconnected: boolean, info?: EventStreamOpenInfo) {
        state.hasOpened = true;
        for (const sub of [...listeners]) {
          if (listeners.has(sub)) sub.opened(reconnected, info);
        }
      },
      event(ev: EventSourceMessage) {
        for (const sub of [...listeners]) {
          if (listeners.has(sub)) sub.event(ev);
        }
      },
      ended(reason?: StreamEndReason) {
        if (sharedAdminStream === state) {
          sharedAdminStream = null;
        }
        for (const sub of [...listeners]) {
          if (listeners.has(sub)) sub.ended(reason);
        }
        listeners.clear();
      },
    });
  }

  const state = sharedAdminStream;
  state.listeners.add(listener);
  if (state.status !== 'connecting') {
    listener.status(state.status);
  }
  if (state.hasOpened && state.status === 'connected') {
    listener.opened(false);
  }

  return () => {
    state.listeners.delete(listener);
    if (state.listeners.size === 0) {
      if (sharedAdminStream === state) {
        sharedAdminStream = null;
      }
      state.stop();
    }
  };
}

/**
 * Opens the dedicated Admin-only SSE stream (/api/v1/admin/events) with
 * exponential backoff reconnection. Shared by System (readings, overview),
 * Logs, Backups, Jobs, AI, Storage, Mobile Push, and Admin Bell notifications.
 *
 * Multiple live subscribers using the default connector share a single HTTP
 * stream per tab; passing a custom `connect` keeps the stream isolated for tests.
 *
 * A terminal auth response (401/403) or `auth.expired` closes only this Admin
 * stream without ending the Workspace session.
 */
export function startAdminEventStream(
  listener: AdminEventStreamListener,
  connect: EventStreamConnect = connectAdminEvents,
): () => void {
  if (connect === connectAdminEvents) {
    return subscribeSharedAdminEventStream(listener);
  }
  return startEventStream(connect, listener);
}

/** Parses one `ai.status` SSE data frame into a typed payload, or null if malformed. */
export function parseAdminAIStatusEvent(raw: string): AdminAIStatusEvent | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    const record = parsed as Record<string, unknown>;
    if (typeof record.reason !== 'string' || typeof record.updated_at !== 'string') return null;
    return parsed as AdminAIStatusEvent;
  } catch {
    return null;
  }
}

export interface AdminAIStatusSubscription {
  onStatus: (payload: AdminAIStatusEvent) => void;
  onStreamStatus?: (status: ConnectionStatus) => void;
  onReconnected?: () => void;
  onEnded?: () => void;
}

/**
 * Subscribes to `ai.status` events on the dedicated Admin SSE stream
 * (`/api/v1/admin/events`), filtering out unrelated Admin events and parsing
 * each frame safely.
 */
export function subscribeAdminAIStatus(
  handlers: AdminAIStatusSubscription,
  connect: EventStreamConnect = connectAdminEvents,
): () => void {
  return startAdminEventStream(
    {
      status(streamStatus) {
        handlers.onStreamStatus?.(streamStatus);
      },
      opened(reconnected) {
        if (reconnected) {
          handlers.onReconnected?.();
        }
      },
      event(ev) {
        if (ev.event !== ADMIN_AI_STATUS_EVENT) return;
        const payload = parseAdminAIStatusEvent(ev.data);
        if (payload) {
          handlers.onStatus(payload);
        }
      },
      ended() {
        handlers.onEnded?.();
      },
    },
    connect,
  );
}

/** Parses one `mobile_push.updated` SSE data frame into a typed AdminStatus payload, or null if malformed. */
export function parseAdminMobilePushUpdatedEvent(raw: string): AdminMobilePushStatus | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    const record = parsed as Record<string, unknown>;
    if (
      record.status !== 'disabled' &&
      record.status !== 'enabled' &&
      record.status !== 'revoked'
    ) {
      return null;
    }
    if (!Array.isArray(record.notices)) return null;
    const validNotices = record.notices.every(
      (item) =>
        Boolean(item) &&
        typeof item === 'object' &&
        typeof (item as Record<string, unknown>).id === 'string' &&
        typeof (item as Record<string, unknown>).text === 'string' &&
        typeof (item as Record<string, unknown>).published_at === 'string',
    );
    if (!validNotices) return null;
    return parsed as AdminMobilePushStatus;
  } catch {
    return null;
  }
}

export interface AdminMobilePushSubscription {
  onUpdated: (payload: AdminMobilePushStatus) => void;
  onStreamStatus?: (status: ConnectionStatus) => void;
  onReconnected?: () => void;
  onEnded?: () => void;
}

/**
 * Subscribes to `mobile_push.updated` events on the dedicated Admin SSE stream
 * (`/api/v1/admin/events`), filtering out unrelated Admin events and parsing
 * each frame safely.
 */
export function subscribeAdminMobilePushUpdated(
  handlers: AdminMobilePushSubscription,
  connect: EventStreamConnect = connectAdminEvents,
): () => void {
  return startAdminEventStream(
    {
      status(streamStatus) {
        handlers.onStreamStatus?.(streamStatus);
      },
      opened(reconnected) {
        if (reconnected) {
          handlers.onReconnected?.();
        }
      },
      event(ev) {
        if (ev.event !== ADMIN_MOBILE_PUSH_UPDATED_EVENT) return;
        const payload = parseAdminMobilePushUpdatedEvent(ev.data);
        if (payload) {
          handlers.onUpdated(payload);
        }
      },
      ended() {
        handlers.onEnded?.();
      },
    },
    connect,
  );
}

/** Parses one `storage.usage_changed` Admin SSE data frame, or null if malformed. */
export function parseAdminStorageUsageChangedEvent(
  raw: string,
): AdminStorageUsageChangedEvent | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const record = parsed as Record<string, unknown>;
    if (
      typeof record.total_bytes !== 'number' ||
      !Number.isFinite(record.total_bytes) ||
      typeof record.warning_workspaces !== 'number' ||
      !Number.isFinite(record.warning_workspaces) ||
      typeof record.exceeded_workspaces !== 'number' ||
      !Number.isFinite(record.exceeded_workspaces)
    ) {
      return null;
    }
    if (record.user_ids !== undefined) {
      if (
        !Array.isArray(record.user_ids) ||
        !record.user_ids.every((id) => typeof id === 'string')
      ) {
        return null;
      }
    }
    if (record.policy_changed !== undefined && typeof record.policy_changed !== 'boolean') {
      return null;
    }
    return {
      total_bytes: record.total_bytes,
      warning_workspaces: record.warning_workspaces,
      exceeded_workspaces: record.exceeded_workspaces,
      ...(record.user_ids ? { user_ids: record.user_ids as string[] } : {}),
      ...(record.policy_changed !== undefined ? { policy_changed: record.policy_changed } : {}),
    };
  } catch {
    return null;
  }
}

export interface AdminStorageUsageSubscription {
  onUsageChanged: (payload: AdminStorageUsageChangedEvent) => void;
  onStreamStatus?: (status: ConnectionStatus) => void;
  onReconnected?: () => void;
  onEnded?: () => void;
}

/**
 * Subscribes to `storage.usage_changed` events on the dedicated Admin SSE
 * stream (`/api/v1/admin/events`), filtering out unrelated Admin events.
 */
export function subscribeAdminStorageUsage(
  handlers: AdminStorageUsageSubscription,
  connect: EventStreamConnect = connectAdminEvents,
): () => void {
  return startAdminEventStream(
    {
      status(streamStatus) {
        handlers.onStreamStatus?.(streamStatus);
      },
      opened(reconnected) {
        if (reconnected) {
          handlers.onReconnected?.();
        }
      },
      event(ev) {
        if (ev.event !== ADMIN_STORAGE_USAGE_CHANGED_EVENT) return;
        const payload = parseAdminStorageUsageChangedEvent(ev.data);
        if (payload) {
          handlers.onUsageChanged(payload);
        }
      },
      ended() {
        handlers.onEnded?.();
      },
    },
    connect,
  );
}

/**
 * Applies a parsed `storage.usage_changed` Admin SSE event to TanStack Query
 * cache for `adminID`, patching aggregate totals in-place and invalidating open
 * category breakdowns or affected per-user storage modals.
 */
export function applyAdminStorageUsageEvent(
  queryClient: QueryClient,
  adminID: string,
  payload: AdminStorageUsageChangedEvent,
): void {
  const patched = applyAdminInstanceUsagePatch(queryClient, adminID, payload);
  const instanceKey = adminInstanceUsageKey(adminID);
  if (!patched || hasActiveAdminStorageDetailsView(adminID)) {
    void queryClient.invalidateQueries({ queryKey: instanceKey, refetchType: 'active' });
  }
  if (payload.policy_changed) {
    void queryClient.invalidateQueries({
      queryKey: ['admin', 'storage-threshold', adminID],
      refetchType: 'active',
    });
  }
  const affectedUsers = payload.user_ids;
  void queryClient.invalidateQueries({
    queryKey: ['admin', 'storage-usage', 'user', adminID],
    refetchType: 'active',
    predicate: (query) => {
      if (payload.policy_changed || !affectedUsers || affectedUsers.length === 0) return true;
      const targetUserID = query.queryKey[4];
      return typeof targetUserID === 'string' && affectedUsers.includes(targetUserID);
    },
  });
}

type AdminOperationalBroadcast =
  | {
      readonly type: 'storage.usage_changed';
      readonly tabID: string;
      readonly payload: AdminStorageUsageChangedEvent;
    }
  | {
      readonly type: 'mobile_push.updated';
      readonly tabID: string;
      readonly payload: AdminMobilePushStatus;
    }
  | { readonly type: 'reconnected'; readonly tabID: string };

export interface SubscribeAdminOperationalEventsOptions {
  /** Whether this tab is the elected leader (defaults to true). Followers open 0 HTTP streams and apply BroadcastChannel relays. */
  readonly isLeader?: boolean;
  readonly connect?: EventStreamConnect;
  readonly createBroadcastChannel?: BroadcastChannelFactory;
  readonly tabID?: string;
  readonly getTabID?: () => string;
}

interface SharedOperationalHandle {
  refCount: number;
  stop: () => void;
}

const sharedOperationalHandles = new WeakMap<QueryClient, Map<string, SharedOperationalHandle>>();

function applyAdminMobilePushEvent(
  queryClient: QueryClient,
  adminID: string,
  updated: AdminMobilePushStatus,
): void {
  const key = adminMobilePushKey(adminID);
  void queryClient.cancelQueries({ queryKey: key });
  queryClient.setQueryData(key, updated);
  void queryClient.invalidateQueries({
    queryKey: ['admin', 'general', adminID],
    refetchType: 'active',
  });
  void queryClient.invalidateQueries({ queryKey: ['capabilities'], refetchType: 'active' });
}

function invalidateAdminOperationalOnReconnect(queryClient: QueryClient, adminID: string): void {
  void queryClient.invalidateQueries({
    queryKey: ['admin', 'storage-usage'],
    refetchType: 'active',
  });
  void queryClient.invalidateQueries({
    queryKey: ['admin', 'storage-threshold', adminID],
    refetchType: 'active',
  });
  void queryClient.invalidateQueries({
    queryKey: adminMobilePushKey(adminID),
    refetchType: 'active',
  });
}

function startAdminOperationalSubscription(
  queryClient: QueryClient,
  adminID: string,
  options: SubscribeAdminOperationalEventsOptions,
): () => void {
  const isLeader = options.isLeader ?? true;
  const connect = options.connect ?? connectAdminOperationalEvents;
  const createBroadcastChannel = options.createBroadcastChannel ?? defaultCreateBroadcastChannel;
  const getTabID =
    options.getTabID ??
    (options.tabID !== undefined ? () => options.tabID! : () => workspaceSessionHost.getTabID());
  const channelName = adminOperationalChannelName(adminID);

  let stopped = false;
  let channel: BroadcastChannelLike | null = null;

  const post = (msg: AdminOperationalBroadcast) => {
    try {
      channel?.postMessage(msg);
    } catch {
      // Ignore closed/unavailable BroadcastChannel.
    }
  };

  const openChannel = () => {
    if (stopped || channel) return;
    const ch = createBroadcastChannel(channelName);
    if (!ch) return;
    ch.onmessage = (event) => {
      if (stopped || isLeader) return;
      const raw = event.data;
      if (!raw || typeof raw !== 'object') return;
      const msg = raw as AdminOperationalBroadcast;
      if (msg.tabID === getTabID()) return;
      if (msg.type === 'storage.usage_changed') {
        applyAdminStorageUsageEvent(queryClient, adminID, msg.payload);
      } else if (msg.type === 'mobile_push.updated') {
        applyAdminMobilePushEvent(queryClient, adminID, msg.payload);
      } else if (msg.type === 'reconnected') {
        invalidateAdminOperationalOnReconnect(queryClient, adminID);
      }
    };
    channel = ch;
  };

  const closeChannel = () => {
    if (!channel) return;
    const ch = channel;
    channel = null;
    ch.onmessage = null;
    try {
      ch.close();
    } catch {
      // Ignore close errors.
    }
  };

  const onPageShow = (event: PageTransitionEvent) => {
    if (event.persisted || !channel) openChannel();
  };

  openChannel();
  const win = typeof window !== 'undefined' ? window : null;
  const doc = typeof document !== 'undefined' ? document : null;
  win?.addEventListener('pagehide', closeChannel);
  win?.addEventListener('pageshow', onPageShow);
  doc?.addEventListener('freeze', closeChannel);
  doc?.addEventListener('resume', openChannel);

  let stopStream: (() => void) | null = null;
  if (isLeader) {
    stopStream = startEventStream(connect, {
      status() {},
      opened(reconnected) {
        if (!reconnected || stopped) return;
        invalidateAdminOperationalOnReconnect(queryClient, adminID);
        post({ type: 'reconnected', tabID: getTabID() });
      },
      event(ev) {
        if (stopped) return;
        if (ev.event === ADMIN_STORAGE_USAGE_CHANGED_EVENT) {
          const payload = parseAdminStorageUsageChangedEvent(ev.data);
          if (payload) {
            applyAdminStorageUsageEvent(queryClient, adminID, payload);
            post({ type: 'storage.usage_changed', tabID: getTabID(), payload });
          }
          return;
        }
        if (ev.event === ADMIN_MOBILE_PUSH_UPDATED_EVENT) {
          const updated = parseAdminMobilePushUpdatedEvent(ev.data);
          if (updated) {
            applyAdminMobilePushEvent(queryClient, adminID, updated);
            post({ type: 'mobile_push.updated', tabID: getTabID(), payload: updated });
          }
        }
      },
      ended() {},
    });
  }

  return () => {
    if (stopped) return;
    stopped = true;
    win?.removeEventListener('pagehide', closeChannel);
    win?.removeEventListener('pageshow', onPageShow);
    doc?.removeEventListener('freeze', closeChannel);
    doc?.removeEventListener('resume', openChannel);
    stopStream?.();
    stopStream = null;
    closeChannel();
  };
}

/**
 * Keeps global Admin operational queries (`storage.usage_changed` and
 * `mobile_push.updated`) fresh with zero idle polling:
 * - Only the elected leader tab connects to the filtered Admin SSE stream
 *   (`/api/v1/admin/events?events=storage.usage_changed,mobile_push.updated`),
 *   so the server does not build 1-minute `system.overview` snapshots for
 *   Admins sitting on normal Workspace routes.
 * - Follower tabs open 0 Admin SSE streams and receive relays over BroadcastChannel.
 * - Multiple callers in the same tab (Bell + Admin Storage + User modal) share
 *   one ref-counted handle so each event is applied exactly once.
 */
export function subscribeAdminOperationalEvents(
  queryClient: QueryClient,
  adminID: string,
  optionsOrConnect: SubscribeAdminOperationalEventsOptions | EventStreamConnect = {},
): () => void {
  const options: SubscribeAdminOperationalEventsOptions =
    typeof optionsOrConnect === 'function' ? { connect: optionsOrConnect } : optionsOrConnect;
  const useShared =
    options.connect === undefined &&
    options.createBroadcastChannel === undefined &&
    options.tabID === undefined &&
    options.getTabID === undefined;

  if (!useShared) {
    return startAdminOperationalSubscription(queryClient, adminID, options);
  }

  const key = `${adminID}:${(options.isLeader ?? true) ? 'leader' : 'follower'}`;
  let byAdmin = sharedOperationalHandles.get(queryClient);
  if (!byAdmin) {
    byAdmin = new Map();
    sharedOperationalHandles.set(queryClient, byAdmin);
  }
  let handle = byAdmin.get(key);
  if (!handle) {
    handle = {
      refCount: 0,
      stop: startAdminOperationalSubscription(queryClient, adminID, options),
    };
    byAdmin.set(key, handle);
  }
  handle.refCount += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    handle.refCount -= 1;
    if (handle.refCount <= 0) {
      if (byAdmin.get(key) === handle) byAdmin.delete(key);
      handle.stop();
    }
  };
}
