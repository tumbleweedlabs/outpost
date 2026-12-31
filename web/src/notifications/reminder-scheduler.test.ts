import { QueryClient, QueryObserver } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createWorkspaceEventDispatcher } from '../realtime/dispatcher';
import { createFakeBroadcastHub, createFakeStreamTransport } from '../realtime/test-sync-env';
import { workspaceSessionHost } from '../session/host';
import {
  computeReminderFetchBounds,
  createLocalReminderTimerDriver,
  createReminderBroadcastBridge,
  msUntilNextMidnightInTimeZone,
  reminderBroadcastChannelName,
  reminderErrorRetryDelay,
  REMINDER_LOCAL_TIMER_SLICE_MS,
  REMINDER_LOOKAHEAD_MS,
  REMINDER_MAX_CATCH_UP_MS,
  REMINDER_OVERLAP_MS,
  type DueReminderSnapshot,
  type ScheduledReminderEntry,
} from './reminder-scheduler';

interface FakeEventTarget {
  addEventListener: (type: string, listener: EventListenerOrEventListenerObject) => void;
  removeEventListener: (type: string, listener: EventListenerOrEventListenerObject) => void;
  dispatch: (type: string, event?: Record<string, unknown>) => void;
  listenerCount: () => number;
  visibilityState?: DocumentVisibilityState;
}

function createFakeEventTarget(visibilityState?: DocumentVisibilityState): FakeEventTarget {
  const listeners = new Map<string, Set<(event: Event) => void>>();
  return {
    visibilityState,
    addEventListener(type, listener) {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      const fn =
        typeof listener === 'function' ? listener : (ev: Event) => listener.handleEvent(ev);
      set.add(fn);
    },
    removeEventListener(type, listener) {
      const set = listeners.get(type);
      if (!set) return;
      if (typeof listener === 'function') set.delete(listener);
    },
    dispatch(type, event = {}) {
      for (const fn of [...(listeners.get(type) ?? [])]) {
        fn({ type, ...event } as unknown as Event);
      }
    },
    listenerCount() {
      let count = 0;
      for (const set of listeners.values()) count += set.size;
      return count;
    },
  };
}

interface TestEntry extends ScheduledReminderEntry {
  readonly title: string;
}

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
  workspaceSessionHost.resetForTesting();
  vi.useRealTimers();
});

describe('reminder-scheduler — 24h local timer scheduling, midnight rollover, wake, and SSE invalidation', () => {
  it('computes a single 24h forward lookahead window with bounded catch-up overlap', () => {
    const now = Date.parse('2027-03-10T09:44:00.000Z');
    const initial = computeReminderFetchBounds({
      now,
      lastCheck: undefined,
      seenDueTimes: [],
    });
    expect(initial.since).toBe(now - REMINDER_OVERLAP_MS);
    expect(initial.through).toBe(now + REMINDER_LOOKAHEAD_MS);

    // Covers seen items within 1 hour, clamped at REMINDER_MAX_CATCH_UP_MS.
    const withSeen = computeReminderFetchBounds({
      now,
      lastCheck: now - 5 * 60_000,
      seenDueTimes: [now - 2 * 60 * 60_000],
    });
    expect(withSeen.since).toBe(now - REMINDER_MAX_CATCH_UP_MS);
    expect(withSeen.through).toBe(now + REMINDER_LOOKAHEAD_MS);
  });

  it('schedules upcoming reminders on exact local timers and triggers them with zero refetches', async () => {
    vi.useFakeTimers();
    const start = Date.parse('2027-03-10T09:44:00.000Z');
    vi.setSystemTime(start);

    const win = createFakeEventTarget();
    const doc = createFakeEventTarget('visible');
    const snapshots: Array<DueReminderSnapshot<TestEntry>> = [];
    const refetches: string[] = [];

    const driver = createLocalReminderTimerDriver<TestEntry>({
      timezone: 'UTC',
      now: () => Date.now(),
      monoNow: () => Date.now() - start,
      windowTarget: win as unknown as Window,
      documentTarget: doc as unknown as Document,
      onDueSnapshot: (snap) => snapshots.push(snap),
      onRefetchNeeded: (reason) => refetches.push(reason),
    });
    cleanups.push(() => driver.stop());

    const firstDue = Date.parse('2027-03-10T09:45:00.000Z');
    const secondDue = Date.parse('2027-03-10T10:45:00.000Z');
    driver.setWindow({
      since: start - REMINDER_OVERLAP_MS,
      through: start + REMINDER_LOOKAHEAD_MS,
      items: [
        { key: 'r1', due: firstDue, title: 'Standup' },
        { key: 'r2', due: secondDue, title: 'Design review' },
      ],
    });

    // Boot snapshot has 0 due items right now and 0 refetches.
    expect(snapshots).toHaveLength(1);
    expect(snapshots[0]!.toasts).toEqual([]);
    expect(refetches).toEqual([]);

    // 59s later: still before firstDue; nothing fired, 0 refetches.
    await vi.advanceTimersByTimeAsync(59_000);
    expect(snapshots).toHaveLength(1);
    expect(refetches).toEqual([]);

    // At 09:45:00Z (exact +60s): r1 triggers locally with 0 refetches!
    await vi.advanceTimersByTimeAsync(1_000);
    expect(snapshots).toHaveLength(2);
    expect(snapshots[1]!.toasts.map((t) => t.key)).toEqual(['r1']);
    expect(snapshots[1]!.deliverDesktop).toBe(true);
    expect(refetches).toEqual([]);

    // At 10:45:00Z (+1h): r2 triggers locally with 0 refetches!
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(snapshots).toHaveLength(3);
    expect(snapshots[2]!.toasts.map((t) => t.key)).toEqual(['r1', 'r2']);
    expect(refetches).toEqual([]);
  });

  it('refetches on local midnight rollover in the configured IANA timezone and re-arms for the next day', async () => {
    vi.useFakeTimers();
    // 2027-03-10 23:55:00 in America/New_York (EST, UTC-5; DST begins Mar 14 2027) = 2027-03-11T04:55:00Z
    const start = Date.parse('2027-03-11T04:55:00.000Z');
    vi.setSystemTime(start);

    const expectedDelay = msUntilNextMidnightInTimeZone('America/New_York', start);
    // 5 minutes + 1 second = 301,000ms
    expect(expectedDelay).toBe(301_000);

    const win = createFakeEventTarget();
    const doc = createFakeEventTarget('visible');
    const refetches: string[] = [];

    const driver = createLocalReminderTimerDriver<TestEntry>({
      timezone: 'America/New_York',
      now: () => Date.now(),
      monoNow: () => Date.now() - start,
      windowTarget: win as unknown as Window,
      documentTarget: doc as unknown as Document,
      onDueSnapshot: () => {},
      onRefetchNeeded: (reason) => refetches.push(reason),
    });
    cleanups.push(() => driver.stop());

    await vi.advanceTimersByTimeAsync(300_000);
    expect(refetches).toEqual([]);

    await vi.advanceTimersByTimeAsync(1_000);
    expect(refetches).toEqual(['midnight']);

    // Next midnight (+24h) fires again.
    await vi.advanceTimersByTimeAsync(24 * 60 * 60_000);
    expect(refetches).toEqual(['midnight', 'midnight']);
  });

  it('refetches on sleep wakeup (resume, pageshow persisted, online, or wall-vs-mono clock drift) while firing 0 refetches on normal tab focus', async () => {
    vi.useFakeTimers();
    let wallNow = Date.parse('2027-03-10T10:00:00.000Z');
    let monoNow = 1_000;
    vi.setSystemTime(wallNow);

    const win = createFakeEventTarget();
    const doc = createFakeEventTarget('visible');
    const snapshots: Array<DueReminderSnapshot<TestEntry>> = [];
    const refetches: string[] = [];

    const driver = createLocalReminderTimerDriver<TestEntry>({
      timezone: 'UTC',
      now: () => wallNow,
      monoNow: () => monoNow,
      windowTarget: win as unknown as Window,
      documentTarget: doc as unknown as Document,
      onDueSnapshot: (snap) => snapshots.push(snap),
      onRefetchNeeded: (reason) => refetches.push(reason),
    });
    cleanups.push(() => driver.stop());

    driver.setWindow({
      since: wallNow - REMINDER_OVERLAP_MS,
      through: wallNow + REMINDER_LOOKAHEAD_MS,
      items: [{ key: 'r1', due: wallNow + 30 * 60_000, title: 'Later' }],
    });

    // 1. Normal tab switch / focus 10 seconds later (wall & mono move in lockstep): 0 refetches!
    wallNow += 10_000;
    monoNow += 10_000;
    win.dispatch('focus');
    doc.dispatch('visibilitychange');
    expect(refetches).toEqual([]);

    // 2. Normal pageshow with persisted=false: 0 refetches!
    win.dispatch('pageshow', { persisted: false });
    expect(refetches).toEqual([]);

    // 3. Sleep wakeup detected via wall-clock jumping 5 minutes ahead of paused monotonic clock:
    wallNow += 5 * 60_000;
    monoNow += 500;
    doc.dispatch('visibilitychange');
    expect(refetches).toEqual(['wake']);

    // 4. Page Lifecycle resume event triggers wake refetch:
    doc.dispatch('resume');
    expect(refetches).toEqual(['wake', 'wake']);

    // 5. bfcache pageshow (persisted=true) triggers wake refetch:
    win.dispatch('pageshow', { persisted: true });
    expect(refetches).toEqual(['wake', 'wake', 'wake']);

    // 6. Reconnect online event triggers wake refetch:
    win.dispatch('online');
    expect(refetches).toEqual(['wake', 'wake', 'wake', 'wake']);

    // 7. Stop removes all listeners cleanly.
    driver.stop();
    expect(win.listenerCount()).toBe(0);
    expect(doc.listenerCount()).toBe(0);
  });

  it('invalidates active leader reminder queries on Calendar, Tasks, preferences, and notification dismissals SSE events while staying silent when idle', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const userID = 'user-1';
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity, staleTime: Infinity } },
    });
    const transport = createFakeStreamTransport();
    const dispatcher = createWorkspaceEventDispatcher({
      userID,
      queryClient,
      connect: transport.connect,
      locks: null,
    });
    cleanups.push(() => {
      dispatcher.stop();
      queryClient.clear();
    });

    const calFetch = vi.fn(async () => ({ items: [], since: 0, through: 1 }));
    const taskFetch = vi.fn(async () => ({ items: [], since: 0, through: 1 }));

    const calObserver = new QueryObserver(queryClient, {
      queryKey: ['calendar', userID, 'reminders', 'UTC'],
      queryFn: calFetch,
    });
    const taskObserver = new QueryObserver(queryClient, {
      queryKey: ['tasks', userID, 'reminders', 'UTC'],
      queryFn: taskFetch,
    });
    cleanups.push(calObserver.subscribe(() => {}));
    cleanups.push(taskObserver.subscribe(() => {}));
    await vi.advanceTimersByTimeAsync(0);

    expect(calFetch).toHaveBeenCalledTimes(1);
    expect(taskFetch).toHaveBeenCalledTimes(1);

    dispatcher.start();
    const conn = transport.handles[0]!;
    conn.open({ latestSeq: 10n });
    await vi.advanceTimersByTimeAsync(500);

    // Idle for 5 minutes: ZERO background reminder polls!
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(calFetch).toHaveBeenCalledTimes(1);
    expect(taskFetch).toHaveBeenCalledTimes(1);

    // 1. Calendar event SSE invalidates ONLY Calendar reminders.
    conn.emit(
      'item.changed',
      { pillar: 'calendar', resource_type: 'event', resource_id: 'evt-1', seq: 11 },
      '11',
    );
    await vi.advanceTimersByTimeAsync(200);
    expect(calFetch).toHaveBeenCalledTimes(2);
    expect(taskFetch).toHaveBeenCalledTimes(1);

    // 2. Task SSE invalidates ONLY Task reminders.
    conn.emit(
      'item.changed',
      { pillar: 'tasks', resource_type: 'task', resource_id: 'tsk-1', seq: 12 },
      '12',
    );
    await vi.advanceTimersByTimeAsync(200);
    expect(calFetch).toHaveBeenCalledTimes(2);
    expect(taskFetch).toHaveBeenCalledTimes(2);

    // 3. Preferences SSE invalidates BOTH Calendar and Task reminders.
    conn.emit(
      'item.changed',
      { pillar: 'settings', resource_type: 'preferences', resource_id: userID, seq: 13 },
      '13',
    );
    await vi.advanceTimersByTimeAsync(200);
    expect(calFetch).toHaveBeenCalledTimes(3);
    expect(taskFetch).toHaveBeenCalledTimes(3);

    // 4. Notification dismissals SSE invalidates BOTH Calendar and Task reminders.
    conn.emit(
      'item.changed',
      { pillar: 'notifications', resource_type: 'dismissal', resource_id: 'd-1', seq: 14 },
      '14',
    );
    await vi.advanceTimersByTimeAsync(200);
    expect(calFetch).toHaveBeenCalledTimes(4);
    expect(taskFetch).toHaveBeenCalledTimes(4);
  });

  it('broadcasts due reminders from leader to follower without follower polling, syncs dismissals, and releases BroadcastChannel on pagehide/freeze', () => {
    const hub = createFakeBroadcastHub();
    const leaderWin = createFakeEventTarget();
    const leaderDoc = createFakeEventTarget('visible');
    const followerWin = createFakeEventTarget();
    const followerDoc = createFakeEventTarget('visible');

    const leaderSnap: DueReminderSnapshot<TestEntry> = {
      toasts: [{ key: 't1', due: 1_000, title: 'Quarterly report' }],
      since: 0,
      through: 2_000,
      deliverDesktop: true,
    };
    const leaderDismissals: string[] = [];
    const followerSnapshots: Array<DueReminderSnapshot<TestEntry>> = [];
    const followerDismissals: string[] = [];

    const leaderBridge = createReminderBroadcastBridge<TestEntry>({
      userID: 'usr-1',
      kind: 'tasks',
      timezone: 'UTC',
      tabID: 'tab-leader',
      isLeader: () => true,
      getLatestSnapshot: () => leaderSnap,
      onFollowerSnapshot: () => {},
      onRemoteDismiss: (key) => leaderDismissals.push(key),
      createBroadcastChannel: hub.createChannel,
      windowTarget: leaderWin as unknown as Window,
      documentTarget: leaderDoc as unknown as Document,
    });
    cleanups.push(() => leaderBridge.stop());

    // Follower joins late -> sends reminder.hello -> receives leader snapshot with deliverDesktop: false.
    const followerBridge = createReminderBroadcastBridge<TestEntry>({
      userID: 'usr-1',
      kind: 'tasks',
      timezone: 'UTC',
      tabID: 'tab-follower',
      isLeader: () => false,
      getLatestSnapshot: () => undefined,
      onFollowerSnapshot: (snap) => followerSnapshots.push(snap),
      onRemoteDismiss: (key) => followerDismissals.push(key),
      createBroadcastChannel: hub.createChannel,
      windowTarget: followerWin as unknown as Window,
      documentTarget: followerDoc as unknown as Document,
    });
    cleanups.push(() => followerBridge.stop());

    expect(followerSnapshots).toHaveLength(1);
    expect(followerSnapshots[0]!.toasts.map((t) => t.key)).toEqual(['t1']);
    expect(followerSnapshots[0]!.deliverDesktop).toBe(false);

    // Dismissing in follower clears leader immediately; dismissing in leader clears follower immediately.
    followerBridge.broadcastDismissed('t1');
    expect(leaderDismissals).toEqual(['t1']);
    leaderBridge.broadcastDismissed('t2');
    expect(followerDismissals).toEqual(['t2']);

    // bfcache-safe: pagehide closes BroadcastChannel; pageshow reopens and re-syncs follower.
    const channelName = reminderBroadcastChannelName('usr-1');
    expect(hub.openCount(channelName)).toBe(2);
    followerWin.dispatch('pagehide', { persisted: true });
    expect(hub.openCount(channelName)).toBe(1);
    followerWin.dispatch('pageshow', { persisted: true });
    expect(hub.openCount(channelName)).toBe(2);
    expect(followerSnapshots).toHaveLength(2);
  });

  it('reads workspaceSessionHost.getTabID() dynamically across tab ID rotations for outgoing broadcasts and self-message filtering', () => {
    const hub = createFakeBroadcastHub();
    const initialTabID = workspaceSessionHost.rotateTabID('tab-before-bfcache');
    const win = createFakeEventTarget();
    const doc = createFakeEventTarget('visible');
    const receivedDismissals: string[] = [];

    const bridge = createReminderBroadcastBridge<TestEntry>({
      userID: 'usr-1',
      kind: 'calendar',
      timezone: 'UTC',
      isLeader: () => true,
      getLatestSnapshot: () => undefined,
      onFollowerSnapshot: () => {},
      onRemoteDismiss: (key) => receivedDismissals.push(key),
      createBroadcastChannel: hub.createChannel,
      windowTarget: win as unknown as Window,
      documentTarget: doc as unknown as Document,
    });
    cleanups.push(() => bridge.stop());

    // Spy channel on the same hub captures outgoing messages and simulates peer/echo frames.
    const peerChannel = hub.createChannel(reminderBroadcastChannelName('usr-1'))!;
    const observedOutgoing: Array<{ tabID?: string; key?: string }> = [];
    peerChannel.onmessage = (event) => {
      observedOutgoing.push(event.data as { tabID?: string; key?: string });
    };
    cleanups.push(() => peerChannel.close());

    bridge.broadcastDismissed('evt-before');
    expect(observedOutgoing).toHaveLength(1);
    expect(observedOutgoing[0]!.tabID).toBe(initialTabID);

    // Rotate tabID (e.g. after bfcache pageshow) without recreating the bridge.
    const rotatedTabID = workspaceSessionHost.rotateTabID('tab-after-bfcache');
    bridge.broadcastDismissed('evt-after');
    expect(observedOutgoing).toHaveLength(2);
    expect(observedOutgoing[1]!.tabID).toBe(rotatedTabID);

    // Incoming message carrying the rotated tabID is filtered as a self-message.
    peerChannel.postMessage({
      type: 'reminder.dismissed',
      kind: 'calendar',
      timezone: 'UTC',
      tabID: rotatedTabID,
      key: 'self-echo',
    });
    expect(receivedDismissals).toEqual([]);

    // Incoming message carrying the old tabID is treated as remote (not self).
    peerChannel.postMessage({
      type: 'reminder.dismissed',
      kind: 'calendar',
      timezone: 'UTC',
      tabID: initialTabID,
      key: 'remote-from-old-id',
    });
    expect(receivedDismissals).toEqual(['remote-from-old-id']);
  });

  it('covers a 25-hour autumn DST fall-back day, detects sleep drift on already-visible tabs via 60s local slice, refetches expired windows, and backs off errors', async () => {
    vi.useFakeTimers();

    // 1. 25-hour autumn DST fall-back day in America/New_York (2027-11-07 00:00:01 EDT = 04:00:01Z;
    //    next midnight 2027-11-08 00:00:01 EST = 05:00:01Z -> 25 hours later).
    const dstStart = Date.parse('2027-11-07T04:00:01.000Z');
    const nextMidnightDelay = msUntilNextMidnightInTimeZone('America/New_York', dstStart);
    expect(nextMidnightDelay).toBe(25 * 60 * 60_000);
    const bounds = computeReminderFetchBounds({
      now: dstStart,
      lastCheck: undefined,
      seenDueTimes: [],
    });
    expect(bounds.through - dstStart).toBeGreaterThanOrEqual(nextMidnightDelay);
    expect(bounds.through - dstStart).toBe(REMINDER_LOOKAHEAD_MS);

    // 2. Bounded exponential backoff for failed fetches (5s -> 10s -> 20s -> 40s -> 60s cap).
    expect(reminderErrorRetryDelay(1)).toBe(5_000);
    expect(reminderErrorRetryDelay(2)).toBe(10_000);
    expect(reminderErrorRetryDelay(3)).toBe(20_000);
    expect(reminderErrorRetryDelay(4)).toBe(40_000);
    expect(reminderErrorRetryDelay(5)).toBe(60_000);
    expect(reminderErrorRetryDelay(8)).toBe(60_000);

    // 3. Already-visible tab detects OS sleep drift on the 60s local timer slice with 0 HTTP calls while awake.
    let wallNow = Date.parse('2027-03-10T10:00:00.000Z');
    let monoNow = 10_000;
    vi.setSystemTime(wallNow);
    const win = createFakeEventTarget();
    const doc = createFakeEventTarget('visible');
    const refetches: string[] = [];

    const driver = createLocalReminderTimerDriver<TestEntry>({
      timezone: 'UTC',
      now: () => wallNow,
      monoNow: () => monoNow,
      windowTarget: win as unknown as Window,
      documentTarget: doc as unknown as Document,
      onDueSnapshot: () => {},
      onRefetchNeeded: (reason) => refetches.push(reason),
    });
    cleanups.push(() => driver.stop());

    driver.setWindow({
      since: wallNow - REMINDER_OVERLAP_MS,
      through: wallNow + REMINDER_LOOKAHEAD_MS,
      items: [{ key: 'far', due: wallNow + 4 * 60 * 60_000, title: 'Afternoon' }],
    });

    // Normal 60s slice while awake: wall & mono move together -> 0 refetches.
    wallNow += REMINDER_LOCAL_TIMER_SLICE_MS;
    monoNow += REMINDER_LOCAL_TIMER_SLICE_MS;
    await vi.advanceTimersByTimeAsync(REMINDER_LOCAL_TIMER_SLICE_MS);
    expect(refetches).toEqual([]);

    // OS sleep while tab stayed visible: wall jumps 10 minutes ahead of mono before slice fires -> wake refetch!
    wallNow += 10 * 60_000;
    monoNow += REMINDER_LOCAL_TIMER_SLICE_MS;
    await vi.advanceTimersByTimeAsync(REMINDER_LOCAL_TIMER_SLICE_MS);
    expect(refetches).toEqual(['wake']);

    // 4. Re-promoted leader receiving an already-expired cached window requests an immediate refetch.
    driver.setWindow({
      since: wallNow - 27 * 60 * 60_000,
      through: wallNow - 1_000,
      items: [],
    });
    expect(refetches).toEqual(['wake', 'window_expired']);
  });
});
