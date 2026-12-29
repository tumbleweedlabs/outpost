import { useEffect, useRef, useSyncExternalStore } from 'react';
import { resolveTimeZone, todayKey, toWallClock } from './date-time';

const TICK_INTERVAL_MS = 30_000;
const MAX_TIMEOUT_MS = 2_147_483_647;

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

/** Milliseconds until 00:00:01 on the next calendar day in the given IANA timezone (min 1s). */
export function msUntilNextMidnight(timeZone: string, now: Date = new Date()): number {
  const zone = resolveTimeZone(timeZone);
  const cur = wallClockParts(now, zone);
  if (!cur) return 60_000;
  const today = cur.date;
  let target = now.getTime() + ((24 - cur.h) * 3600 - cur.m * 60 - cur.s + 1) * 1000;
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
          // Midnight itself was skipped by DST (e.g. 00:00 -> 01:00); keep the first instant of the new day.
          break;
        }
      } else {
        break;
      }
    }
  }
  return Math.min(MAX_TIMEOUT_MS, Math.max(1000, target - now.getTime()));
}

export type TimerHandle = ReturnType<typeof globalThis.setTimeout> | number;

export interface NowClockEnvironment {
  now: () => number;
  setInterval: (cb: () => void, ms: number) => TimerHandle;
  clearInterval: (id: TimerHandle) => void;
  setTimeout: (cb: () => void, ms: number) => TimerHandle;
  clearTimeout: (id: TimerHandle) => void;
  addWindowListener?: (type: 'focus' | 'pageshow', cb: () => void) => void;
  removeWindowListener?: (type: 'focus' | 'pageshow', cb: () => void) => void;
  addDocumentListener?: (type: 'visibilitychange' | 'resume', cb: () => void) => void;
  removeDocumentListener?: (type: 'visibilitychange' | 'resume', cb: () => void) => void;
  isDocumentHidden?: () => boolean;
}

export interface NowClock {
  subscribe: (listener: () => void) => () => void;
  subscribeTimeZone: (timeZone: string) => () => void;
  getSnapshot: () => Date;
  refresh: () => Date;
}

/**
 * Shared wall-clock store that stays fresh across long-open tabs, tab hiding,
 * Page Lifecycle freeze/resume, system sleep/wake, Wayland/tiling-WM focus
 * changes, and explicit local-midnight rollovers in each subscribed IANA zone.
 */
export function createNowClock(env: NowClockEnvironment): NowClock {
  let currentMs = env.now();
  let currentDate = new Date(currentMs);
  const listeners = new Set<() => void>();
  let intervalId: TimerHandle | undefined;
  const midnightTimers = new Map<string, { count: number; timer: TimerHandle | undefined }>();

  const scheduleMidnight = (zone: string, reference: Date) => {
    const entry = midnightTimers.get(zone);
    if (!entry) return;
    if (entry.timer !== undefined) {
      env.clearTimeout(entry.timer);
    }
    const delay = msUntilNextMidnight(zone, reference);
    entry.timer = env.setTimeout(() => {
      refreshInternal(true);
    }, delay);
  };

  const rescheduleAllMidnights = (reference: Date) => {
    for (const zone of midnightTimers.keys()) {
      scheduleMidnight(zone, reference);
    }
  };

  const refreshInternal = (forceReschedule = false): Date => {
    const nextMs = env.now();
    if (nextMs !== currentMs) {
      currentMs = nextMs;
      currentDate = new Date(nextMs);
      rescheduleAllMidnights(currentDate);
      for (const listener of listeners) listener();
    } else if (forceReschedule) {
      rescheduleAllMidnights(currentDate);
    }
    return currentDate;
  };

  const onVisibilityChange = () => {
    if (!env.isDocumentHidden?.()) {
      refreshInternal();
    }
  };

  const onWakeEvent = () => {
    refreshInternal();
  };

  const start = () => {
    const nextMs = env.now();
    if (nextMs !== currentMs) {
      currentMs = nextMs;
      currentDate = new Date(nextMs);
      rescheduleAllMidnights(currentDate);
    }
    if (intervalId === undefined) {
      intervalId = env.setInterval(() => refreshInternal(), TICK_INTERVAL_MS);
    }
    env.addDocumentListener?.('visibilitychange', onVisibilityChange);
    env.addDocumentListener?.('resume', onWakeEvent);
    env.addWindowListener?.('focus', onWakeEvent);
    env.addWindowListener?.('pageshow', onWakeEvent);
  };

  const stop = () => {
    if (intervalId !== undefined) {
      env.clearInterval(intervalId);
      intervalId = undefined;
    }
    env.removeDocumentListener?.('visibilitychange', onVisibilityChange);
    env.removeDocumentListener?.('resume', onWakeEvent);
    env.removeWindowListener?.('focus', onWakeEvent);
    env.removeWindowListener?.('pageshow', onWakeEvent);
  };

  return {
    subscribe(listener) {
      const wasEmpty = listeners.size === 0;
      listeners.add(listener);
      if (wasEmpty) start();
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) stop();
      };
    },
    subscribeTimeZone(timeZone) {
      const zone = resolveTimeZone(timeZone);
      const existing = midnightTimers.get(zone);
      if (existing) {
        existing.count += 1;
      } else {
        midnightTimers.set(zone, { count: 1, timer: undefined });
        scheduleMidnight(zone, new Date(env.now()));
      }
      return () => {
        const entry = midnightTimers.get(zone);
        if (!entry) return;
        entry.count -= 1;
        if (entry.count <= 0) {
          if (entry.timer !== undefined) env.clearTimeout(entry.timer);
          midnightTimers.delete(zone);
        }
      };
    },
    getSnapshot() {
      return currentDate;
    },
    refresh() {
      return refreshInternal();
    },
  };
}

function browserClockEnvironment(): NowClockEnvironment {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return {
      now: () => Date.now(),
      setInterval: (cb, ms) => globalThis.setInterval(cb, ms),
      clearInterval: (id) => globalThis.clearInterval(id as ReturnType<typeof globalThis.setInterval>),
      setTimeout: (cb, ms) => globalThis.setTimeout(cb, ms),
      clearTimeout: (id) => globalThis.clearTimeout(id as ReturnType<typeof globalThis.setTimeout>),
    };
  }
  return {
    now: () => Date.now(),
    setInterval: (cb, ms) => window.setInterval(cb, ms),
    clearInterval: (id) => window.clearInterval(id as number),
    setTimeout: (cb, ms) => window.setTimeout(cb, ms),
    clearTimeout: (id) => window.clearTimeout(id as number),
    addWindowListener: (type, cb) => window.addEventListener(type, cb),
    removeWindowListener: (type, cb) => window.removeEventListener(type, cb),
    addDocumentListener: (type, cb) => document.addEventListener(type, cb),
    removeDocumentListener: (type, cb) => document.removeEventListener(type, cb),
    isDocumentHidden: () => document.hidden,
  };
}

const sharedClock = createNowClock(browserClockEnvironment());

/**
 * Imperatively refreshes the shared wall-clock store to a fresh `new Date()`,
 * notifying every mounted subscriber immediately when time has moved, and
 * returns that fresh instant. Use inside action handlers (such as Today buttons
 * and keyboard shortcuts) so actions never act on a stale render-time date.
 */
export function refreshNow(): Date {
  return sharedClock.refresh();
}

/**
 * Shared reactive wall-clock instant. Updates on a 30-second interval,
 * `visibilitychange`, `focus`, `pageshow`, Page Lifecycle `resume`, and an
 * explicit local-midnight timer for `timeZone` (defaults to browser timezone).
 */
export function useNow(timeZone?: string): Date {
  const resolvedZone = resolveTimeZone(timeZone);
  useEffect(() => sharedClock.subscribeTimeZone(resolvedZone), [resolvedZone]);
  return useSyncExternalStore(
    sharedClock.subscribe,
    sharedClock.getSnapshot,
    sharedClock.getSnapshot,
  );
}

/** Epoch milliseconds from the shared reactive wall clock. */
export function useNowMs(timeZone?: string): number {
  return useNow(timeZone).getTime();
}

/**
 * Today's YYYY-MM-DD civil date in `timeZone`, updated reactively across
 * midnight, tab visibility/focus/pageshow/resume transitions, and sleep/wake.
 * Only triggers a React re-render when the formatted civil day actually changes.
 */
export function useToday(timeZone?: string): string {
  const resolvedZone = resolveTimeZone(timeZone);
  useEffect(() => sharedClock.subscribeTimeZone(resolvedZone), [resolvedZone]);
  const getToday = () => {
    const snap = sharedClock.getSnapshot();
    const key = todayKey({ timezone: resolvedZone }, snap);
    return key || snap.toISOString().slice(0, 10);
  };
  return useSyncExternalStore(sharedClock.subscribe, getToday, getToday);
}

/**
 * Subscribes to today's civil date in `timeZone` and invokes `onRollover` when
 * the local date advances within the same `contextKey` (skipping initial mount
 * and context/timezone switches).
 */
export function useOnLocalDayRollover(
  timeZone: string | undefined,
  contextKey: string,
  onRollover: (nextToday: string) => void,
  enabled = true,
): string {
  const resolvedZone = resolveTimeZone(timeZone);
  const today = useToday(resolvedZone);
  const onRolloverRef = useRef(onRollover);
  onRolloverRef.current = onRollover;
  const lastSeenRef = useRef<{ contextKey: string; zone: string; today: string }>({
    contextKey,
    zone: resolvedZone,
    today,
  });

  useEffect(() => {
    const prev = lastSeenRef.current;
    const sameContext = prev.contextKey === contextKey && prev.zone === resolvedZone;
    lastSeenRef.current = { contextKey, zone: resolvedZone, today };
    if (enabled && sameContext && prev.today !== today) {
      onRolloverRef.current(today);
    }
  }, [contextKey, enabled, resolvedZone, today]);

  return today;
}
