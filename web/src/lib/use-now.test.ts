import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { todayKey } from './date-time';
import {
  createNowClock,
  msUntilNextMidnight,
  refreshNow,
  useNow,
  useNowMs,
  useToday,
  type NowClockEnvironment,
} from './use-now';

function createFakeEnv() {
  const windowListeners = new Map<string, Set<() => void>>();
  const documentListeners = new Map<string, Set<() => void>>();
  let hidden = false;

  const env: NowClockEnvironment = {
    now: () => Date.now(),
    setInterval: (cb, ms) => globalThis.setInterval(cb, ms),
    clearInterval: (id) =>
      globalThis.clearInterval(id as ReturnType<typeof globalThis.setInterval>),
    setTimeout: (cb, ms) => globalThis.setTimeout(cb, ms),
    clearTimeout: (id) => globalThis.clearTimeout(id as ReturnType<typeof globalThis.setTimeout>),
    addWindowListener: (type, cb) => {
      if (!windowListeners.has(type)) windowListeners.set(type, new Set());
      windowListeners.get(type)!.add(cb);
    },
    removeWindowListener: (type, cb) => {
      windowListeners.get(type)?.delete(cb);
    },
    addDocumentListener: (type, cb) => {
      if (!documentListeners.has(type)) documentListeners.set(type, new Set());
      documentListeners.get(type)!.add(cb);
    },
    removeDocumentListener: (type, cb) => {
      documentListeners.get(type)?.delete(cb);
    },
    isDocumentHidden: () => hidden,
  };

  return {
    env,
    setHidden(next: boolean) {
      hidden = next;
    },
    dispatchWindow(type: 'focus' | 'pageshow') {
      for (const cb of windowListeners.get(type) ?? []) cb();
    },
    dispatchDocument(type: 'visibilitychange' | 'resume') {
      for (const cb of documentListeners.get(type) ?? []) cb();
    },
    listenerCount() {
      let total = 0;
      for (const set of windowListeners.values()) total += set.size;
      for (const set of documentListeners.values()) total += set.size;
      return total;
    },
  };
}

describe('use-now shared wall clock', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('rolls over at midnight in a user timezone different from UTC/browser without waiting for the 30s tick', () => {
    // 2027-03-14T14:59:50Z is 2027-03-14 23:59:50 in Asia/Tokyo (UTC+9), mid-afternoon in UTC.
    vi.setSystemTime(new Date('2027-03-14T14:59:50Z'));
    const fake = createFakeEnv();
    const clock = createNowClock(fake.env);
    const onChange = vi.fn();

    const unsub = clock.subscribe(onChange);
    const unsubZone = clock.subscribeTimeZone('Asia/Tokyo');

    expect(todayKey({ timezone: 'Asia/Tokyo' }, clock.getSnapshot())).toBe('2027-03-14');

    // Advance 12s (shorter than the 30s interval) across Tokyo midnight.
    vi.advanceTimersByTime(12_000);
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(todayKey({ timezone: 'Asia/Tokyo' }, clock.getSnapshot())).toBe('2027-03-15');
    expect(todayKey({ timezone: 'UTC' }, clock.getSnapshot())).toBe('2027-03-14');

    unsubZone();
    unsub();
    expect(fake.listenerCount()).toBe(0);
  });

  it('schedules explicit midnight rollover accurately across DST spring-forward, fall-back, and midnight-skip days', () => {
    // Spring-forward 23-hour day in America/New_York (2027-03-14): 00:30 EST -> next midnight is 22h30m01s later.
    const springStart = new Date('2027-03-14T05:30:00Z');
    vi.setSystemTime(springStart);
    const fakeSpring = createFakeEnv();
    const springClock = createNowClock(fakeSpring.env);
    const springChange = vi.fn();
    const unsub1 = springClock.subscribe(springChange);
    const unsubZone1 = springClock.subscribeTimeZone('America/New_York');

    const springDelay = msUntilNextMidnight('America/New_York', springStart);
    expect(springDelay).toBe((22 * 3600 + 30 * 60 + 1) * 1000);
    expect(todayKey({ timezone: 'America/New_York' }, springClock.getSnapshot())).toBe(
      '2027-03-14',
    );

    // Jump right before midnight without advancing timers, then advance 5 seconds across midnight.
    vi.setSystemTime(new Date(springStart.getTime() + springDelay - 3_000));
    springClock.refresh();
    expect(todayKey({ timezone: 'America/New_York' }, springClock.getSnapshot())).toBe(
      '2027-03-14',
    );
    vi.advanceTimersByTime(5_000);
    expect(todayKey({ timezone: 'America/New_York' }, springClock.getSnapshot())).toBe(
      '2027-03-15',
    );
    unsubZone1();
    unsub1();

    // Fall-back 25-hour day in America/New_York (2027-11-07): 00:30 EDT -> next midnight is 24h30m01s later.
    const fallStart = new Date('2027-11-07T04:30:00Z');
    const fallDelay = msUntilNextMidnight('America/New_York', fallStart);
    expect(fallDelay).toBe((24 * 3600 + 30 * 60 + 1) * 1000);
    expect(
      todayKey({ timezone: 'America/New_York' }, new Date(fallStart.getTime() + fallDelay)),
    ).toBe('2027-11-08');

    // Midnight itself skipped by DST in America/Havana (2027-03-14 jumps 00:00 -> 01:00 CDT).
    const havanaStart = new Date('2027-03-14T04:00:00Z'); // 2027-03-13 23:00:00 CST
    const havanaDelay = msUntilNextMidnight('America/Havana', havanaStart);
    expect(havanaDelay).toBe((3600 + 1) * 1000);
    expect(
      todayKey({ timezone: 'America/Havana' }, new Date(havanaStart.getTime() + havanaDelay)),
    ).toBe('2027-03-14');
  });

  it('updates immediately on visibilitychange (visible), resume, focus, pageshow, and imperative refresh after a multi-day jump', () => {
    vi.setSystemTime(new Date('2027-03-14T10:00:00Z'));
    const fake = createFakeEnv();
    const clock = createNowClock(fake.env);
    const onChange = vi.fn();

    const unsub = clock.subscribe(onChange);
    const unsubZone = clock.subscribeTimeZone('America/Los_Angeles');

    // While hidden, visibilitychange does not fire an unnecessary update.
    fake.setHidden(true);
    vi.setSystemTime(new Date('2027-03-16T18:00:00Z'));
    fake.dispatchDocument('visibilitychange');
    expect(onChange).toHaveBeenCalledTimes(0);

    // Returning to visible updates immediately.
    fake.setHidden(false);
    fake.dispatchDocument('visibilitychange');
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(todayKey({ timezone: 'America/Los_Angeles' }, clock.getSnapshot())).toBe('2027-03-16');

    // Page Lifecycle resume updates immediately without visibilitychange.
    vi.setSystemTime(new Date('2027-03-18T18:00:00Z'));
    fake.dispatchDocument('resume');
    expect(onChange).toHaveBeenCalledTimes(2);
    expect(todayKey({ timezone: 'America/Los_Angeles' }, clock.getSnapshot())).toBe('2027-03-18');

    // Window focus updates immediately without visibilitychange.
    vi.setSystemTime(new Date('2027-03-20T18:00:00Z'));
    fake.dispatchWindow('focus');
    expect(onChange).toHaveBeenCalledTimes(3);
    expect(todayKey({ timezone: 'America/Los_Angeles' }, clock.getSnapshot())).toBe('2027-03-20');

    // Window pageshow updates immediately.
    vi.setSystemTime(new Date('2027-03-22T18:00:00Z'));
    fake.dispatchWindow('pageshow');
    expect(onChange).toHaveBeenCalledTimes(4);
    expect(todayKey({ timezone: 'America/Los_Angeles' }, clock.getSnapshot())).toBe('2027-03-22');

    // Imperative refresh updates immediately (e.g. Today button pressed before any lifecycle event).
    vi.setSystemTime(new Date('2027-03-24T18:00:00Z'));
    const fresh = clock.refresh();
    expect(fresh.toISOString()).toBe('2027-03-24T18:00:00.000Z');
    expect(onChange).toHaveBeenCalledTimes(5);
    expect(todayKey({ timezone: 'America/Los_Angeles' }, clock.getSnapshot())).toBe('2027-03-24');

    // After jumping forward, the midnight timer is rescheduled for the new day (2027-03-24 11:00 PDT -> 13h00m01s).
    vi.setSystemTime(new Date('2027-03-25T06:59:55Z')); // 2027-03-24 23:59:55 PDT
    clock.refresh();
    vi.advanceTimersByTime(7_000); // crosses 00:00:01 PDT without hitting 30s interval
    expect(todayKey({ timezone: 'America/Los_Angeles' }, clock.getSnapshot())).toBe('2027-03-25');

    // Periodic 30-second tick fires at t+30s (06:59:55 + 30s = 07:00:25Z) for current-time indicators.
    vi.advanceTimersByTime(30_000);
    expect(clock.getSnapshot().toISOString()).toBe('2027-03-25T07:00:25.000Z');

    unsubZone();
    unsub();
    expect(fake.listenerCount()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('exposes live timezone-aware values through useNow, useNowMs, useToday, and refreshNow across DST rollover', () => {
    function Probe({ zone }: { zone: string }) {
      const now = useNow(zone);
      const ms = useNowMs(zone);
      const today = useToday(zone);
      return createElement('div', null, `${now.toISOString()}|${ms}|${today}`);
    }

    // Before New York spring-forward midnight (2027-03-14 23:59:55 EDT = 2027-03-15T03:59:55Z).
    const beforeMidnight = new Date('2027-03-15T03:59:55Z');
    vi.setSystemTime(beforeMidnight);
    expect(refreshNow().getTime()).toBe(beforeMidnight.getTime());
    expect(renderToStaticMarkup(createElement(Probe, { zone: 'America/New_York' }))).toContain(
      `${beforeMidnight.toISOString()}|${beforeMidnight.getTime()}|2027-03-14`,
    );
    // In Asia/Tokyo it is already 2027-03-15 at the exact same instant.
    expect(renderToStaticMarkup(createElement(Probe, { zone: 'Asia/Tokyo' }))).toContain(
      `${beforeMidnight.toISOString()}|${beforeMidnight.getTime()}|2027-03-15`,
    );

    // Advance 10 seconds across New York midnight -> refreshNow updates shared hook snapshots immediately.
    const afterMidnight = new Date('2027-03-15T04:00:05Z');
    vi.setSystemTime(afterMidnight);
    expect(refreshNow().getTime()).toBe(afterMidnight.getTime());
    expect(renderToStaticMarkup(createElement(Probe, { zone: 'America/New_York' }))).toContain(
      `${afterMidnight.toISOString()}|${afterMidnight.getTime()}|2027-03-15`,
    );
  });
});
