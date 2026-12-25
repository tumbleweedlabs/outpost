import { useQuery, useQueryClient, type QueryKey } from '@tanstack/react-query';
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import {
  defaultCreateBroadcastChannel,
  getLocalTabID,
  type BroadcastChannelFactory,
  type BroadcastChannelLike,
} from '../cache/active-store';
import { resolveTimeZone, toWallClock } from '../lib/date-time';
import { useWorkspaceEventDispatcher } from '../realtime/use-workspace-events';
import type { SyncRole } from '../realtime/sync-leader';

export const REMINDER_OVERLAP_MS = 2 * 60_000;
export const REMINDER_MAX_CATCH_UP_MS = 60 * 60_000;
// 26h covers a full 25-hour autumn DST fall-back day with margin (server allows 48h).
export const REMINDER_LOOKAHEAD_MS = 26 * 60 * 60_000;
export const REMINDER_SLEEP_DRIFT_MS = 30_000;
export const REMINDER_WINDOW_REFILL_MARGIN_MS = 60_000;
export const REMINDER_LOCAL_TIMER_SLICE_MS = 60_000;

const MAX_DUE_TIMEOUT_MS = 24 * 60 * 60_000;
/** Bounded exponential backoff (5s -> 10s -> 20s -> 40s -> 60s) used ONLY while in error. */
export function reminderErrorRetryDelay(failureCount: number): number {
  const step = Math.min(Math.max(0, failureCount - 1), 4);
  return Math.min(60_000, 5_000 * 2 ** step);
}

export type ReminderKind = 'calendar' | 'tasks';

export interface ScheduledReminderEntry {
  readonly key: string;
  readonly due: number;
}

export interface ScheduledReminderWindow<TEntry extends ScheduledReminderEntry> {
  readonly items: readonly TEntry[];
  readonly since: number;
  readonly through: number;
}

export interface DueReminderSnapshot<TEntry extends ScheduledReminderEntry> {
  readonly toasts: readonly TEntry[];
  readonly since: number;
  readonly through: number;
  /** Only the leader tab emits in-tab desktop `new Notification(...)` alerts. */
  readonly deliverDesktop: boolean;
}

export type ReminderBroadcastMessage<TEntry extends ScheduledReminderEntry = ScheduledReminderEntry> =
  | {
      readonly type: 'reminder.hello';
      readonly kind: ReminderKind;
      readonly timezone: string;
      readonly tabID: string;
    }
  | {
      readonly type: 'reminder.snapshot';
      readonly kind: ReminderKind;
      readonly timezone: string;
      readonly tabID: string;
      readonly toasts: readonly TEntry[];
      readonly since: number;
      readonly through: number;
    }
  | {
      readonly type: 'reminder.dismissed';
      readonly kind: ReminderKind;
      readonly timezone: string;
      readonly tabID: string;
      readonly key: string;
    };

export function reminderBroadcastChannelName(userID: string): string {
  return `outpost:reminders:${userID}`;
}

function wallClockParts(date: Date, timezone: string): { date: string; h: number; m: number; s: number } | null {
  const wall = toWallClock(date, { timezone });
  if (!wall) return null;
  return {
    date: wall.slice(0, 10),
    h: Number(wall.slice(11, 13)),
    m: Number(wall.slice(14, 16)),
    s: Number(wall.slice(17, 19)),
  };
}

/**
 * Milliseconds until 00:00:01 on the next calendar day in `timeZone` (min 1s).
 * Mirrors `msUntilNextMidnight` in `tasks/api/counts.ts` without cross-pillar coupling.
 */
export function msUntilNextMidnightInTimeZone(timeZone: string, nowMs: number = Date.now()): number {
  const zone = resolveTimeZone(timeZone);
  const now = new Date(nowMs);
  const cur = wallClockParts(now, zone);
  if (!cur) return 60_000;
  const today = cur.date;
  let target = nowMs + ((24 - cur.h) * 3600 - cur.m * 60 - cur.s + 1) * 1000;
  for (let i = 0; i < 3; i++) {
    const cand = wallClockParts(new Date(target), zone);
    if (!cand) break;
    if (cand.date <= today) {
      target += ((24 - cand.h) * 3600 - cand.m * 60 - cand.s + 1) * 1000;
    } else {
      const secsIntoDay = cand.h * 3600 + cand.m * 60 + cand.s;
      if (secsIntoDay > 5) {
        const earlier = target - (secsIntoDay - 1) * 1000;
        const earlierParts = wallClockParts(new Date(earlier), zone);
        if (earlierParts && earlierParts.date > today) {
          target = earlier;
        } else {
          break;
        }
      } else {
        break;
      }
    }
  }
  return Math.max(1_000, target - nowMs);
}

/**
 * Computes the single-fetch reminder window `(since, through]` spanning up to
 * 1 hour of catch-up and 24 hours of forward lookahead.
 */
export function computeReminderFetchBounds(params: {
  readonly now: number;
  readonly lastCheck: number | undefined;
  readonly seenDueTimes: Iterable<number>;
}): { readonly since: number; readonly through: number } {
  const { now, lastCheck, seenDueTimes } = params;
  let from = Math.min(lastCheck ?? now, now) - REMINDER_OVERLAP_MS;
  for (const due of seenDueTimes) {
    from = Math.min(from, due - 1);
  }
  const since = Math.max(now - REMINDER_MAX_CATCH_UP_MS, Math.min(from, now - 1_000));
  const through = now + REMINDER_LOOKAHEAD_MS;
  return { since, through };
}

/**
 * Splits a sorted 24-hour reminder window into items already due at `now` and
 * the earliest upcoming due timestamp strictly after `now`.
 */
export function evaluateReminderWindow<TEntry extends ScheduledReminderEntry>(
  window: ScheduledReminderWindow<TEntry>,
  now: number,
): {
  readonly due: readonly TEntry[];
  readonly nextDue: number | undefined;
  readonly through: number;
} {
  const due: TEntry[] = [];
  let nextDue: number | undefined;
  for (const item of window.items) {
    if (item.due <= now) {
      due.push(item);
    } else if (nextDue === undefined || item.due < nextDue) {
      nextDue = item.due;
    }
  }
  return {
    due,
    nextDue,
    through: Math.min(now, window.through),
  };
}

export interface LocalReminderTimerDriverOptions<TEntry extends ScheduledReminderEntry> {
  readonly timezone: string;
  readonly now?: () => number;
  readonly monoNow?: () => number;
  readonly onDueSnapshot: (snapshot: DueReminderSnapshot<TEntry>) => void;
  readonly onRefetchNeeded: (reason: 'midnight' | 'wake' | 'window_expired') => void;
  readonly windowTarget?: Pick<Window, 'addEventListener' | 'removeEventListener'> | null;
  readonly documentTarget?: (Pick<Document, 'addEventListener' | 'removeEventListener'> & {
    readonly visibilityState?: DocumentVisibilityState;
  }) | null;
}

export interface LocalReminderTimerDriver<TEntry extends ScheduledReminderEntry> {
  setWindow(window: ScheduledReminderWindow<TEntry> | undefined): void;
  checkWakeup(forceRefetch?: boolean): void;
  stop(): void;
}

/**
 * Pure imperative leader scheduler that turns a fetched 24-hour reminder window
 * into exact local `setTimeout` triggers, a single local-midnight rollover
 * timer, and sleep-wakeup / clock-jump detection with zero idle polling.
 */
export function createLocalReminderTimerDriver<TEntry extends ScheduledReminderEntry>(
  options: LocalReminderTimerDriverOptions<TEntry>,
): LocalReminderTimerDriver<TEntry> {
  const {
    timezone,
    onDueSnapshot,
    onRefetchNeeded,
  } = options;
  const nowFn = options.now ?? (() => Date.now());
  const monoNowFn = options.monoNow ?? (() => (typeof performance !== 'undefined' ? performance.now() : Date.now()));
  const win = options.windowTarget !== undefined
    ? options.windowTarget
    : (typeof window !== 'undefined' ? window : null);
  const doc = options.documentTarget !== undefined
    ? options.documentTarget
    : (typeof document !== 'undefined' ? document : null);

  let stopped = false;
  let currentWindow: ScheduledReminderWindow<TEntry> | undefined;
  let dueTimer: ReturnType<typeof setTimeout> | undefined;
  let wakeProbeTimer: ReturnType<typeof setTimeout> | undefined;
  let midnightTimer: ReturnType<typeof setTimeout> | undefined;
  let lastDueKeys = new Set<string>();
  let anchorWall = nowFn();
  let anchorMono = monoNowFn();

  const clearDueTimer = () => {
    if (dueTimer !== undefined) {
      clearTimeout(dueTimer);
      dueTimer = undefined;
    }
  };

  const clearWakeProbeTimer = () => {
    if (wakeProbeTimer !== undefined) {
      clearTimeout(wakeProbeTimer);
      wakeProbeTimer = undefined;
    }
  };

  const clearMidnightTimer = () => {
    if (midnightTimer !== undefined) {
      clearTimeout(midnightTimer);
      midnightTimer = undefined;
    }
  };

  const resetAnchor = () => {
    anchorWall = nowFn();
    anchorMono = monoNowFn();
  };

  const armWakeProbe = () => {
    clearWakeProbeTimer();
    if (stopped || !currentWindow) return;
    wakeProbeTimer = setTimeout(() => {
      wakeProbeTimer = undefined;
      if (stopped || !currentWindow) return;
      const wall = nowFn();
      const mono = monoNowFn();
      const drift = Math.abs((wall - anchorWall) - (mono - anchorMono));
      anchorWall = wall;
      anchorMono = mono;

      if (drift > REMINDER_SLEEP_DRIFT_MS) {
        evaluateAndArm(false);
        onRefetchNeeded('wake');
        armMidnight();
        armWakeProbe();
        return;
      }
      if (wall >= currentWindow.through - REMINDER_WINDOW_REFILL_MARGIN_MS) {
        evaluateAndArm(false);
        onRefetchNeeded('window_expired');
        armWakeProbe();
        return;
      }
      if (currentWindow.items.some((item) => item.due <= wall && !lastDueKeys.has(item.key))) {
        evaluateAndArm(false);
      }
      armWakeProbe();
    }, REMINDER_LOCAL_TIMER_SLICE_MS);
  };

  const evaluateAndArm = (forceEmit: boolean) => {
    clearDueTimer();
    if (stopped || !currentWindow) return;
    const now = nowFn();
    const { due, nextDue, through } = evaluateReminderWindow(currentWindow, now);

    const nextKeys = new Set(due.map((item) => item.key));
    const keysChanged =
      forceEmit
      || nextKeys.size !== lastDueKeys.size
      || [...nextKeys].some((key) => !lastDueKeys.has(key));
    lastDueKeys = nextKeys;

    if (keysChanged) {
      onDueSnapshot({
        toasts: due,
        since: currentWindow.since,
        through,
        deliverDesktop: true,
      });
    }

    if (nextDue !== undefined) {
      const delay = Math.min(MAX_DUE_TIMEOUT_MS, Math.max(0, nextDue - now));
      dueTimer = setTimeout(() => {
        dueTimer = undefined;
        if (stopped || !currentWindow) return;
        const firedAt = nowFn();
        resetAnchor();
        evaluateAndArm(false);
        if (firedAt >= currentWindow.through - REMINDER_WINDOW_REFILL_MARGIN_MS) {
          onRefetchNeeded('window_expired');
        }
      }, delay);
    }
  };

  const armMidnight = () => {
    clearMidnightTimer();
    if (stopped) return;
    const delay = msUntilNextMidnightInTimeZone(timezone, nowFn());
    midnightTimer = setTimeout(() => {
      midnightTimer = undefined;
      if (stopped) return;
      resetAnchor();
      onRefetchNeeded('midnight');
      armMidnight();
    }, delay);
  };

  const checkWakeup = (forceRefetch = false) => {
    if (stopped) return;
    const wall = nowFn();
    const mono = monoNowFn();
    const wallDelta = wall - anchorWall;
    const monoDelta = mono - anchorMono;
    const drift = Math.abs(wallDelta - monoDelta);
    anchorWall = wall;
    anchorMono = mono;

    if (forceRefetch || drift > REMINDER_SLEEP_DRIFT_MS) {
      evaluateAndArm(false);
      onRefetchNeeded('wake');
      armMidnight();
      return;
    }

    if (currentWindow && wall >= currentWindow.through - REMINDER_WINDOW_REFILL_MARGIN_MS) {
      evaluateAndArm(false);
      onRefetchNeeded('window_expired');
      armMidnight();
      return;
    }

    // Normal focus / visibility return with healthy clock: never refetch over HTTP;
    // only promote any reminder whose timer was throttled in the background.
    if (currentWindow && currentWindow.items.some((item) => item.due <= wall && !lastDueKeys.has(item.key))) {
      evaluateAndArm(false);
    }
  };

  const onResume = () => checkWakeup(true);
  const onPageShow = (event: Event) => {
    const persisted = (event as { persisted?: boolean }).persisted;
    if (persisted) checkWakeup(true);
  };
  const onOnline = () => checkWakeup(true);
  const onVisibilityChange = () => {
    if (doc?.visibilityState === 'visible') checkWakeup(false);
  };
  const onFocus = () => checkWakeup(false);

  doc?.addEventListener('resume', onResume);
  doc?.addEventListener('visibilitychange', onVisibilityChange);
  win?.addEventListener('pageshow', onPageShow);
  win?.addEventListener('online', onOnline);
  win?.addEventListener('focus', onFocus);
  armMidnight();

  return {
    setWindow(window) {
      if (stopped) return;
      currentWindow = window;
      resetAnchor();
      if (!window) {
        clearDueTimer();
        clearWakeProbeTimer();
        lastDueKeys = new Set();
        return;
      }
      evaluateAndArm(true);
      armWakeProbe();
      if (nowFn() >= window.through - REMINDER_WINDOW_REFILL_MARGIN_MS) {
        onRefetchNeeded('window_expired');
      }
    },
    checkWakeup,
    stop() {
      if (stopped) return;
      stopped = true;
      clearDueTimer();
      clearWakeProbeTimer();
      clearMidnightTimer();
      doc?.removeEventListener('resume', onResume);
      doc?.removeEventListener('visibilitychange', onVisibilityChange);
      win?.removeEventListener('pageshow', onPageShow);
      win?.removeEventListener('online', onOnline);
      win?.removeEventListener('focus', onFocus);
    },
  };
}

export interface UseScheduledRemindersOptions<TEntry extends ScheduledReminderEntry> {
  readonly userID: string;
  readonly kind: ReminderKind;
  readonly timezone: string;
  readonly queryKey: QueryKey;
  readonly seen: ReadonlyMap<string, number>;
  readonly fetchWindow: (params: {
    readonly from: string;
    readonly through: string;
    readonly signal?: AbortSignal;
  }) => Promise<readonly TEntry[]>;
  readonly onRemoteDismiss?: (key: string) => void;
  readonly createBroadcastChannel?: BroadcastChannelFactory;
}

export interface ReminderBroadcastBridgeOptions<TEntry extends ScheduledReminderEntry> {
  readonly userID: string;
  readonly kind: ReminderKind;
  readonly timezone: string;
  readonly tabID: string;
  readonly isLeader: () => boolean;
  readonly getLatestSnapshot: () => DueReminderSnapshot<TEntry> | undefined;
  readonly onFollowerSnapshot: (snapshot: DueReminderSnapshot<TEntry>) => void;
  readonly onRemoteDismiss?: (key: string) => void;
  readonly createBroadcastChannel?: BroadcastChannelFactory;
  readonly windowTarget?: Pick<Window, 'addEventListener' | 'removeEventListener'> | null;
  readonly documentTarget?: Pick<Document, 'addEventListener' | 'removeEventListener'> | null;
}

export interface ReminderBroadcastBridge<TEntry extends ScheduledReminderEntry> {
  broadcastSnapshot(snapshot: DueReminderSnapshot<TEntry>): void;
  broadcastDismissed(key: string): void;
  requestLeaderSnapshot(): void;
  stop(): void;
}

/**
 * bfcache-safe BroadcastChannel bridge syncing due reminder snapshots from the
 * elected leader tab to follower tabs and cross-tab dismissals without follower polling.
 */
export function createReminderBroadcastBridge<TEntry extends ScheduledReminderEntry>(
  options: ReminderBroadcastBridgeOptions<TEntry>,
): ReminderBroadcastBridge<TEntry> {
  const {
    userID,
    kind,
    timezone,
    tabID,
    isLeader,
    getLatestSnapshot,
    onFollowerSnapshot,
    onRemoteDismiss,
    createBroadcastChannel = defaultCreateBroadcastChannel,
  } = options;
  const win = options.windowTarget !== undefined
    ? options.windowTarget
    : (typeof window !== 'undefined' ? window : null);
  const doc = options.documentTarget !== undefined
    ? options.documentTarget
    : (typeof document !== 'undefined' ? document : null);

  const channelName = reminderBroadcastChannelName(userID);
  let closed = false;
  let channel: BroadcastChannelLike | null = null;

  const post = (message: ReminderBroadcastMessage<TEntry>) => {
    try {
      channel?.postMessage(message);
    } catch {
      // Ignore closed/unavailable BroadcastChannel.
    }
  };

  const handleMessage = (raw: unknown) => {
    if (closed || typeof raw !== 'object' || raw === null) return;
    const msg = raw as ReminderBroadcastMessage<TEntry>;
    if (msg.tabID === tabID || msg.kind !== kind || msg.timezone !== timezone) return;

    if (msg.type === 'reminder.hello') {
      if (isLeader()) {
        const current = getLatestSnapshot();
        if (current) {
          post({
            type: 'reminder.snapshot',
            kind,
            timezone,
            tabID,
            toasts: current.toasts,
            since: current.since,
            through: current.through,
          });
        }
      }
      return;
    }

    if (msg.type === 'reminder.dismissed') {
      onRemoteDismiss?.(msg.key);
      return;
    }

    if (msg.type === 'reminder.snapshot' && !isLeader()) {
      onFollowerSnapshot({
        toasts: msg.toasts,
        since: msg.since,
        through: msg.through,
        deliverDesktop: false,
      });
    }
  };

  const openChannel = () => {
    if (closed || channel) return;
    const ch = createBroadcastChannel(channelName);
    if (!ch) return;
    ch.onmessage = (event) => handleMessage(event.data);
    channel = ch;
    if (!isLeader()) {
      post({ type: 'reminder.hello', kind, timezone, tabID });
    }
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

  const onPageShow = (event: Event) => {
    const persisted = (event as { persisted?: boolean }).persisted;
    if (persisted || !channel) openChannel();
  };

  openChannel();
  win?.addEventListener('pagehide', closeChannel);
  win?.addEventListener('pageshow', onPageShow);
  doc?.addEventListener('freeze', closeChannel);
  doc?.addEventListener('resume', openChannel);

  return {
    broadcastSnapshot(snapshot) {
      if (closed || !isLeader()) return;
      post({
        type: 'reminder.snapshot',
        kind,
        timezone,
        tabID,
        toasts: snapshot.toasts,
        since: snapshot.since,
        through: snapshot.through,
      });
    },
    broadcastDismissed(key) {
      if (closed) return;
      post({
        type: 'reminder.dismissed',
        kind,
        timezone,
        tabID,
        key,
      });
    },
    requestLeaderSnapshot() {
      if (closed || isLeader()) return;
      post({ type: 'reminder.hello', kind, timezone, tabID });
    },
    stop() {
      if (closed) return;
      closed = true;
      win?.removeEventListener('pagehide', closeChannel);
      win?.removeEventListener('pageshow', onPageShow);
      doc?.removeEventListener('freeze', closeChannel);
      doc?.removeEventListener('resume', openChannel);
      closeChannel();
    },
  };
}

const subscribeNoop = () => () => {};
const getLeaderRole = (): SyncRole => 'leader';

/**
 * Coordinates 24-hour reminder fetching and exact local timer scheduling in the
 * elected leader tab while broadcasting due reminders and dismissals cleanly to
 * follower tabs with zero follower HTTP requests and zero idle polling.
 */
export function useScheduledReminders<TEntry extends ScheduledReminderEntry>(
  options: UseScheduledRemindersOptions<TEntry>,
): {
  readonly snapshot: DueReminderSnapshot<TEntry> | undefined;
  readonly isLeader: boolean;
  readonly broadcastDismissed: (key: string) => void;
} {
  const {
    userID,
    kind,
    timezone,
    queryKey,
    seen,
    fetchWindow,
    onRemoteDismiss,
    createBroadcastChannel = defaultCreateBroadcastChannel,
  } = options;

  const queryClient = useQueryClient();
  const dispatcher = useWorkspaceEventDispatcher();
  const role: SyncRole = useSyncExternalStore(
    dispatcher ? dispatcher.subscribeRole : subscribeNoop,
    dispatcher ? dispatcher.getRole : getLeaderRole,
    dispatcher ? dispatcher.getRole : getLeaderRole,
  );
  const isLeader = role === 'leader';
  const isLeaderRef = useRef(isLeader);
  isLeaderRef.current = isLeader;

  const tabIDRef = useRef<string | null>(null);
  if (tabIDRef.current === null) {
    tabIDRef.current = getLocalTabID();
  }
  const tabID = tabIDRef.current;

  const lastCheckRef = useRef<number | undefined>(undefined);
  const latestSnapshotRef = useRef<DueReminderSnapshot<TEntry> | undefined>(undefined);
  const [snapshot, setSnapshot] = useState<DueReminderSnapshot<TEntry> | undefined>(undefined);
  const bridgeRef = useRef<ReminderBroadcastBridge<TEntry> | null>(null);
  const onRemoteDismissRef = useRef(onRemoteDismiss);
  onRemoteDismissRef.current = onRemoteDismiss;
  const fetchWindowRef = useRef(fetchWindow);
  fetchWindowRef.current = fetchWindow;
  const queryKeyRef = useRef(queryKey);
  queryKeyRef.current = queryKey;

  const broadcastDismissed = useCallback((key: string) => {
    bridgeRef.current?.broadcastDismissed(key);
  }, []);

  useEffect(() => {
    const bridge = createReminderBroadcastBridge<TEntry>({
      userID,
      kind,
      timezone,
      tabID,
      isLeader: () => isLeaderRef.current,
      getLatestSnapshot: () => latestSnapshotRef.current,
      onFollowerSnapshot(followerSnapshot) {
        latestSnapshotRef.current = followerSnapshot;
        setSnapshot(followerSnapshot);
      },
      onRemoteDismiss(key) {
        onRemoteDismissRef.current?.(key);
      },
      createBroadcastChannel,
    });
    bridgeRef.current = bridge;
    return () => {
      bridge.stop();
      if (bridgeRef.current === bridge) {
        bridgeRef.current = null;
      }
    };
  }, [createBroadcastChannel, kind, tabID, timezone, userID]);

  // When this tab becomes a follower, request the leader's snapshot; when
  // promoted (or re-promoted after suspension) to leader, invalidate any old
  // cached window so the leader always schedules from fresh 26h server data.
  const wasLeaderRef = useRef(isLeader);
  useEffect(() => {
    const wasLeader = wasLeaderRef.current;
    wasLeaderRef.current = isLeader;
    if (!isLeader) {
      bridgeRef.current?.requestLeaderSnapshot();
    } else if (!wasLeader) {
      void queryClient.invalidateQueries({ queryKey: queryKeyRef.current, exact: true });
    }
  }, [isLeader, queryClient]);

  const query = useQuery<ScheduledReminderWindow<TEntry>>({
    queryKey,
    enabled: isLeader,
    staleTime: Infinity,
    refetchInterval: (q) => (q.state.status === 'error' ? reminderErrorRetryDelay(q.state.fetchFailureCount) : false),
    refetchOnWindowFocus: false,
    queryFn: async ({ signal }) => {
      const now = Date.now();
      const { since, through } = computeReminderFetchBounds({
        now,
        lastCheck: lastCheckRef.current,
        seenDueTimes: seen.values(),
      });
      const items = await fetchWindowRef.current({
        from: new Date(since).toISOString(),
        through: new Date(through).toISOString(),
        signal,
      });
      lastCheckRef.current = now;
      return {
        items: [...items].sort((a, b) => a.due - b.due),
        since,
        through,
      };
    },
  });

  const driverRef = useRef<LocalReminderTimerDriver<TEntry> | null>(null);

  useEffect(() => {
    if (!isLeader) {
      driverRef.current?.stop();
      driverRef.current = null;
      return;
    }

    const driver = createLocalReminderTimerDriver<TEntry>({
      timezone,
      onDueSnapshot(next) {
        latestSnapshotRef.current = next;
        setSnapshot(next);
        bridgeRef.current?.broadcastSnapshot(next);
      },
      onRefetchNeeded() {
        void queryClient.invalidateQueries({ queryKey: queryKeyRef.current, exact: true });
      },
    });
    driverRef.current = driver;

    return () => {
      driver.stop();
      if (driverRef.current === driver) {
        driverRef.current = null;
      }
    };
  }, [isLeader, queryClient, timezone]);

  useEffect(() => {
    if (!isLeader || !driverRef.current) return;
    driverRef.current.setWindow(query.data);
  }, [isLeader, query.data]);

  return {
    snapshot,
    isLeader,
    broadcastDismissed,
  };
}
