import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createSharedDeviceActivityMiddleware,
  HEADER_ACTIVITY,
  HEADER_TAB_ID,
} from '../api/shared-device-middleware';
import type { BroadcastChannelLike } from '../lib/broadcast-channel';
import { createWorkspaceSessionHost } from '../session/host';
import { createFakeMultiHostEnv } from '../session/test-helpers';
import {
  createSharedDeviceSessionController,
  formatIdleCountdown,
  type SharedDeviceMonitorState,
  type SharedSessionStatus,
} from './shared-device-monitor';

function createChannelBus() {
  const channels = new Map<
    string,
    Set<{ onmessage: ((ev: MessageEvent<unknown>) => void) | null }>
  >();
  return (name: string): BroadcastChannelLike => {
    let set = channels.get(name);
    if (!set) {
      set = new Set();
      channels.set(name, set);
    }
    const endpoint: BroadcastChannelLike = {
      name,
      onmessage: null,
      postMessage(message: unknown) {
        for (const peer of [...(channels.get(name) ?? [])]) {
          if (peer !== endpoint) {
            peer.onmessage?.({ data: message } as MessageEvent<unknown>);
          }
        }
      },
      close() {
        channels.get(name)?.delete(endpoint);
      },
    };
    set.add(endpoint);
    return endpoint;
  };
}

function createFakeEventTarget() {
  const listeners = new Map<string, Set<EventListenerOrEventListenerObject>>();
  return {
    addEventListener(type: string, fn: EventListenerOrEventListenerObject) {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(fn);
    },
    removeEventListener(type: string, fn: EventListenerOrEventListenerObject) {
      listeners.get(type)?.delete(fn);
    },
    dispatch(type: string, event?: unknown) {
      for (const fn of [...(listeners.get(type) ?? [])]) {
        if (typeof fn === 'function') fn(event as Event);
        else fn.handleEvent(event as Event);
      }
    },
  };
}

function makeSession(nowMs: number, idleInSec: number, absInSec = 8 * 3600): SharedSessionStatus {
  return {
    id: 'ses_shared_1',
    shared_device: true,
    idle_expires_at: new Date(nowMs + idleInSec * 1000).toISOString(),
    absolute_expires_at: new Date(nowMs + absInSec * 1000).toISOString(),
    idle_timeout_seconds: 1800,
  };
}

describe('Shared Device Session lifecycle controller', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-24T12:00:00.000Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('formats countdowns cleanly', () => {
    expect(formatIdleCountdown(120_000)).toBe('2:00');
    expect(formatIdleCountdown(61_001)).toBe('1:02');
    expect(formatIdleCountdown(5_000)).toBe('0:05');
    expect(formatIdleCountdown(0)).toBe('0:00');
  });

  it('shows the 2-minute idle warning, lets Stay signed in extend, and syncs sibling tabs', async () => {
    const bus = createChannelBus();
    const winA = createFakeEventTarget();
    const winB = createFakeEventTarget();
    const docA = {
      ...createFakeEventTarget(),
      visibilityState: 'visible' as DocumentVisibilityState,
    };
    const docB = {
      ...createFakeEventTarget(),
      visibilityState: 'visible' as DocumentVisibilityState,
    };

    const statesA: SharedDeviceMonitorState[] = [];
    const statesB: SharedDeviceMonitorState[] = [];
    const expiredA = vi.fn();
    const expiredB = vi.fn();

    const touchActivity = vi.fn(async () => makeSession(Date.now(), 1800));
    const checkSession = vi.fn(async () => null);

    const initial = makeSession(Date.now(), 180); // 3 minutes until idle expiry
    const ctrlA = createSharedDeviceSessionController({
      userID: 'usr_1',
      tabID: 'tab_a',
      initialSession: initial,
      createBroadcastChannel: bus,
      touchActivity,
      checkSession,
      sendCloseBeacon: vi.fn(),
      onExpired: expiredA,
      onStateChange: (s) => statesA.push(s),
      windowTarget: winA as unknown as Window,
      documentTarget: docA as unknown as Document,
    });
    const ctrlB = createSharedDeviceSessionController({
      userID: 'usr_1',
      tabID: 'tab_b',
      initialSession: initial,
      createBroadcastChannel: bus,
      touchActivity,
      checkSession,
      sendCloseBeacon: vi.fn(),
      onExpired: expiredB,
      onStateChange: (s) => statesB.push(s),
      windowTarget: winB as unknown as Window,
      documentTarget: docB as unknown as Document,
    });

    ctrlA.start();
    ctrlB.start();
    expect(ctrlA.getState().warningVisible).toBe(false);
    expect(ctrlB.getState().warningVisible).toBe(false);

    // Advance 60s -> now 2:00 remaining -> warning appears on both tabs.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(ctrlA.getState().warningVisible).toBe(true);
    expect(ctrlB.getState().warningVisible).toBe(true);
    expect(ctrlA.getState().canExtend).toBe(true);

    // Stray pointer movement does NOT auto-dismiss once warning is open.
    winA.dispatch('pointerdown');
    expect(touchActivity).not.toHaveBeenCalled();
    expect(ctrlA.getState().warningVisible).toBe(true);

    // Clicking "Stay signed in" on Tab A extends on server and dismisses warning on BOTH Tab A and Tab B.
    await ctrlA.staySignedIn();
    expect(touchActivity).toHaveBeenCalledWith('tab_a');
    expect(ctrlA.getState().warningVisible).toBe(false);
    expect(ctrlB.getState().warningVisible).toBe(false);
    expect(expiredA).not.toHaveBeenCalled();
    expect(expiredB).not.toHaveBeenCalled();

    ctrlA.stop();
    ctrlB.stop();
  });

  it('tracks real interactive activity before the warning and slides via POST /shared-session/activity', async () => {
    const win = createFakeEventTarget();
    const doc = {
      ...createFakeEventTarget(),
      visibilityState: 'visible' as DocumentVisibilityState,
    };
    const touchActivity = vi.fn(async () => makeSession(Date.now(), 1800));
    const ctrl = createSharedDeviceSessionController({
      userID: 'usr_1',
      tabID: 'tab_1',
      initialSession: makeSession(Date.now(), 1800),
      createBroadcastChannel: createChannelBus(),
      touchActivity,
      checkSession: vi.fn(async () => null),
      sendCloseBeacon: vi.fn(),
      onExpired: vi.fn(),
      windowTarget: win as unknown as Window,
      documentTarget: doc as unknown as Document,
    });
    ctrl.start();

    expect(ctrl.isRecentUserInteraction()).toBe(false);
    await vi.advanceTimersByTimeAsync(65_000);
    // Idle so far -> zero activity calls.
    expect(touchActivity).not.toHaveBeenCalled();

    // Real user keydown slides the session once after activitySyncIntervalMs.
    win.dispatch('keydown');
    expect(ctrl.isRecentUserInteraction()).toBe(true);
    expect(touchActivity).toHaveBeenCalledTimes(1);

    // After interactiveWindowMs (5s), isRecentUserInteraction turns false again so background GETs stay background.
    await vi.advanceTimersByTimeAsync(6_000);
    expect(ctrl.isRecentUserInteraction()).toBe(false);

    ctrl.stop();
  });

  it('verifies expiry via non-sliding checkSession and triggers onExpired when server confirms expiry', async () => {
    const win = createFakeEventTarget();
    const doc = {
      ...createFakeEventTarget(),
      visibilityState: 'visible' as DocumentVisibilityState,
    };
    const onExpired = vi.fn();
    const checkSession = vi.fn(async () => null);
    const ctrl = createSharedDeviceSessionController({
      userID: 'usr_1',
      tabID: 'tab_exp',
      initialSession: makeSession(Date.now(), 10),
      createBroadcastChannel: createChannelBus(),
      touchActivity: vi.fn(),
      checkSession,
      sendCloseBeacon: vi.fn(),
      onExpired,
      windowTarget: win as unknown as Window,
      documentTarget: doc as unknown as Document,
    });
    ctrl.start();
    expect(ctrl.getState().warningVisible).toBe(true);

    await vi.advanceTimersByTimeAsync(10_500);
    expect(checkSession).toHaveBeenCalledWith('tab_exp');
    expect(onExpired).toHaveBeenCalledTimes(1);
    ctrl.stop();
  });

  it('sends pagehide close beacon, lets live sibling tab cancel via non-sliding check, and rotates tabID on bfcache pageshow', async () => {
    const bus = createChannelBus();
    const winA = createFakeEventTarget();
    const winB = createFakeEventTarget();
    const docA = {
      ...createFakeEventTarget(),
      visibilityState: 'visible' as DocumentVisibilityState,
    };
    const docB = {
      ...createFakeEventTarget(),
      visibilityState: 'visible' as DocumentVisibilityState,
    };
    const beaconA = vi.fn();
    const beaconB = vi.fn();
    const checkA = vi.fn(async () => makeSession(Date.now(), 1800));
    const checkB = vi.fn(async () => makeSession(Date.now(), 1800));

    const ctrlA = createSharedDeviceSessionController({
      userID: 'usr_1',
      tabID: 'tab_a',
      initialSession: makeSession(Date.now(), 1800),
      createBroadcastChannel: bus,
      touchActivity: vi.fn(),
      checkSession: checkA,
      sendCloseBeacon: beaconA,
      onExpired: vi.fn(),
      windowTarget: winA as unknown as Window,
      documentTarget: docA as unknown as Document,
    });
    const ctrlB = createSharedDeviceSessionController({
      userID: 'usr_1',
      tabID: 'tab_b',
      initialSession: makeSession(Date.now(), 1800),
      createBroadcastChannel: bus,
      touchActivity: vi.fn(),
      checkSession: checkB,
      sendCloseBeacon: beaconB,
      onExpired: vi.fn(),
      windowTarget: winB as unknown as Window,
      documentTarget: docB as unknown as Document,
    });
    ctrlA.start();
    ctrlB.start();

    // Tab A closes: sends beacon with tab_a and notifies Tab B, which cancels grace timer via checkSession('tab_b').
    winA.dispatch('pagehide', { persisted: true });
    expect(beaconA).toHaveBeenCalledWith('tab_a');
    await Promise.resolve();
    expect(checkB).toHaveBeenCalledWith('tab_b');

    // Tab A restores from bfcache: rotates tabID and verifies session with new tabID.
    winA.dispatch('pageshow', { persisted: true });
    expect(ctrlA.getTabID()).not.toBe('tab_a');
    expect(checkA).toHaveBeenCalledWith(ctrlA.getTabID());

    ctrlA.stop();
    ctrlB.stop();
  });

  it('hides Stay signed in when approaching the 8-hour absolute cap', () => {
    const nowMs = Date.now();
    const ctrl = createSharedDeviceSessionController({
      userID: 'usr_1',
      tabID: 'tab_abs',
      initialSession: makeSession(nowMs, 60, 60),
      createBroadcastChannel: createChannelBus(),
      touchActivity: vi.fn(),
      checkSession: vi.fn(async () => null),
      sendCloseBeacon: vi.fn(),
      onExpired: vi.fn(),
      windowTarget: createFakeEventTarget() as unknown as Window,
      documentTarget: {
        ...createFakeEventTarget(),
        visibilityState: 'visible',
      } as unknown as Document,
    });
    ctrl.start();
    expect(ctrl.getState().warningVisible).toBe(true);
    expect(ctrl.getState().canExtend).toBe(false);
    ctrl.stop();
  });

  it('ignores transient server errors on sibling tab close, respects server clock skew, resumes after failed sign-out, backs off passive failures, and queues Stay signed in', async () => {
    const bus = createChannelBus();
    const winA = createFakeEventTarget();
    const winB = createFakeEventTarget();
    const docA = {
      ...createFakeEventTarget(),
      visibilityState: 'visible' as DocumentVisibilityState,
    };
    const docB = {
      ...createFakeEventTarget(),
      visibilityState: 'visible' as DocumentVisibilityState,
    };
    const expiredB = vi.fn();

    // Skew client clock +10 minutes ahead of server; serverClockOffsetMs (-600_000) prevents false immediate expiry.
    const serverNowMs = Date.now() - 10 * 60 * 1000;
    const skewedSession = makeSession(serverNowMs, 180); // 3 min left on server clock

    let resolveFirstTouch!: (s: SharedSessionStatus) => void;
    let touchCount = 0;
    const touchB = vi.fn(() => {
      touchCount += 1;
      if (touchCount === 1) {
        return new Promise<SharedSessionStatus>((resolve) => {
          resolveFirstTouch = resolve;
        });
      }
      return Promise.resolve(makeSession(Date.now() - 10 * 60 * 1000, 1800));
    });

    const ctrlA = createSharedDeviceSessionController({
      userID: 'usr_1',
      tabID: 'tab_a',
      initialSession: skewedSession,
      serverClockOffsetMs: -10 * 60 * 1000,
      createBroadcastChannel: bus,
      touchActivity: vi.fn(),
      checkSession: vi.fn(async () => skewedSession),
      sendCloseBeacon: vi.fn(),
      onExpired: vi.fn(),
      windowTarget: winA as unknown as Window,
      documentTarget: docA as unknown as Document,
    });
    const ctrlB = createSharedDeviceSessionController({
      userID: 'usr_1',
      tabID: 'tab_b',
      initialSession: skewedSession,
      serverClockOffsetMs: -10 * 60 * 1000,
      createBroadcastChannel: bus,
      touchActivity: touchB,
      checkSession: vi.fn(async () => {
        throw new Error('503 temporary');
      }),
      sendCloseBeacon: vi.fn(),
      onExpired: expiredB,
      windowTarget: winB as unknown as Window,
      documentTarget: docB as unknown as Document,
    });

    ctrlA.start();
    ctrlB.start();
    // With clock skew accounted for, 3 minutes remain -> warning NOT yet visible, not expired.
    expect(ctrlB.getState().warningVisible).toBe(false);
    expect(expiredB).not.toHaveBeenCalled();

    // Tab A closes while Tab B's checkSession hits a transient 503 -> Tab B must NOT sign out!
    winA.dispatch('pagehide', { persisted: false });
    await Promise.resolve();
    expect(expiredB).not.toHaveBeenCalled();

    // Failed sign-out: setSigningOut(true) then setSigningOut(false) resumes warning schedule.
    ctrlB.setSigningOut(true);
    ctrlB.setSigningOut(false);

    // Advance 65s -> warning appears; start a passive sync just before warning, then call staySignedIn while in flight.
    await vi.advanceTimersByTimeAsync(65_000);
    expect(ctrlB.getState().warningVisible).toBe(true);
    const stayP = ctrlB.staySignedIn();
    // First call resolves with still-soon deadline; staySignedIn triggers cleanly.
    resolveFirstTouch(makeSession(Date.now() - 10 * 60 * 1000, 1800));
    await stayP;
    expect(ctrlB.getState().warningVisible).toBe(false);

    // Passive sync failure backs off instead of hammering on every keystroke.
    const failTouch = vi.fn(async () => {
      throw new Error('network');
    });
    const winC = createFakeEventTarget();
    const ctrlC = createSharedDeviceSessionController({
      userID: 'usr_1',
      tabID: 'tab_c',
      initialSession: makeSession(Date.now(), 1800),
      createBroadcastChannel: bus,
      touchActivity: failTouch,
      checkSession: vi.fn(async () => null),
      sendCloseBeacon: vi.fn(),
      onExpired: vi.fn(),
      windowTarget: winC as unknown as Window,
      documentTarget: {
        ...createFakeEventTarget(),
        visibilityState: 'visible',
      } as unknown as Document,
    });
    ctrlC.start();
    await vi.advanceTimersByTimeAsync(65_000);
    winC.dispatch('keydown');
    await Promise.resolve();
    expect(failTouch).toHaveBeenCalledTimes(1);
    winC.dispatch('keydown');
    await Promise.resolve();
    // Backoff suppresses immediate retry on next keystroke.
    expect(failTouch).toHaveBeenCalledTimes(1);

    ctrlA.stop();
    ctrlB.stop();
    ctrlC.stop();
  });

  it('routes tabID rotation, server clock offset, and default expiry termination through sessionHost', async () => {
    const env = createFakeMultiHostEnv();
    const tab = env.createTab({ initialTabID: 'host-tab-initial' });
    const session = tab.openSession({ userID: 'usr_host', isSharedDevice: true });
    const terminateSpy = vi.spyOn(tab.host, 'terminateUser').mockResolvedValue(true);

    // Server clock is 10 minutes behind client clock.
    const serverNowMs = Date.now() - 10 * 60 * 1000;
    tab.host.observeServerDate(new Date(serverNowMs).toUTCString(), Date.now());
    expect(tab.host.getServerClockOffsetMs()).toBe(-10 * 60 * 1000);

    const win = createFakeEventTarget();
    const doc = {
      ...createFakeEventTarget(),
      visibilityState: 'visible' as DocumentVisibilityState,
    };
    const checkSession = vi
      .fn<(tabID: string) => Promise<SharedSessionStatus | null>>()
      .mockResolvedValueOnce(makeSession(serverNowMs, 180))
      .mockResolvedValueOnce(null);

    const ctrl = createSharedDeviceSessionController({
      userID: 'usr_host',
      initialSession: makeSession(serverNowMs, 180), // 3 min left on server clock
      sessionHost: tab.host,
      createBroadcastChannel: createChannelBus(),
      touchActivity: vi.fn(),
      checkSession,
      sendCloseBeacon: vi.fn(),
      windowTarget: win as unknown as Window,
      documentTarget: doc as unknown as Document,
    });

    ctrl.start();
    // Reads initial tabID and server clock offset from sessionHost.
    expect(ctrl.getTabID()).toBe('host-tab-initial');
    expect(ctrl.getState().warningVisible).toBe(false);

    // bfcache pageshow rotates tabID on sessionHost and passes rotated ID to checkSession.
    win.dispatch('pagehide', { persisted: true });
    win.dispatch('pageshow', { persisted: true });
    const rotatedTabID = ctrl.getTabID();
    expect(rotatedTabID).not.toBe('host-tab-initial');
    expect(tab.host.getTabID()).toBe(rotatedTabID);
    expect(checkSession).toHaveBeenCalledWith(rotatedTabID);
    await Promise.resolve();

    // Advance past 3-minute deadline -> second checkSession returns null -> default onExpired calls host.terminateUser.
    await vi.advanceTimersByTimeAsync(181_000);
    expect(terminateSpy).toHaveBeenCalledWith('usr_host', 'auth.expired');

    ctrl.stop();
    session.dispose();
    env.cleanup();
  });

  it('keeps explicit test tabID isolated from sessionHost on pageshow rotation', () => {
    const isolatedHost = createWorkspaceSessionHost({ initialTabID: 'global-host-tab' });
    const win = createFakeEventTarget();
    const doc = {
      ...createFakeEventTarget(),
      visibilityState: 'visible' as DocumentVisibilityState,
    };
    const ctrl = createSharedDeviceSessionController({
      userID: 'usr_iso',
      tabID: 'explicit-tab',
      sessionHost: isolatedHost,
      initialSession: makeSession(Date.now(), 1800),
      createBroadcastChannel: createChannelBus(),
      touchActivity: vi.fn(),
      checkSession: vi.fn(async () => makeSession(Date.now(), 1800)),
      sendCloseBeacon: vi.fn(),
      onExpired: vi.fn(),
      windowTarget: win as unknown as Window,
      documentTarget: doc as unknown as Document,
    });

    ctrl.start();
    win.dispatch('pageshow', { persisted: true });
    expect(ctrl.getTabID()).not.toBe('explicit-tab');
    expect(isolatedHost.getTabID()).toBe('global-host-tab');
    ctrl.stop();
    isolatedHost.resetForTesting();
  });
});

describe('createSharedDeviceActivityMiddleware', () => {
  it('leaves personal sessions untouched and tags Shared Device interactive vs background requests', async () => {
    let recent = false;
    let active = false;
    const mw = createSharedDeviceActivityMiddleware({
      getContext: () =>
        active
          ? {
              userID: 'usr_1',
              getTabID: () => 'tab_shared',
              isRecentUserInteraction: () => recent,
            }
          : null,
    });

    // Personal session: no headers added.
    const personalReq = new Request('https://outpost.test/api/v1/notes');
    const personalRes = await mw.onRequest!({
      request: personalReq,
      schemaPath: '/api/v1/notes',
      params: {},
      options: {} as never,
      id: '1',
    });
    expect(personalRes).toBeUndefined();
    expect(personalReq.headers.has(HEADER_TAB_ID)).toBe(false);

    // Active Shared Device Session, idle GET -> background + tab ID.
    active = true;
    recent = false;
    const idleGet = new Request('https://outpost.test/api/v1/notes', { method: 'GET' });
    await mw.onRequest!({
      request: idleGet,
      schemaPath: '/api/v1/notes',
      params: {},
      options: {} as never,
      id: '2',
    });
    expect(idleGet.headers.get(HEADER_TAB_ID)).toBe('tab_shared');
    expect(idleGet.headers.get(HEADER_ACTIVITY)).toBe('background');

    // Untagged background POST outside recent interaction window -> explicitly tagged background so it never slides.
    const idlePost = new Request('https://outpost.test/api/v1/me/push-subscriptions', {
      method: 'POST',
    });
    await mw.onRequest!({
      request: idlePost,
      schemaPath: '/api/v1/me/push-subscriptions',
      params: {},
      options: {} as never,
      id: '2b',
    });
    expect(idlePost.headers.get(HEADER_ACTIVITY)).toBe('background');
    expect(idlePost.headers.get(HEADER_TAB_ID)).toBe('tab_shared');

    // Active Shared Device Session, recent user interaction -> interactive.
    recent = true;
    const interactiveGet = new Request('https://outpost.test/api/v1/notes', { method: 'GET' });
    await mw.onRequest!({
      request: interactiveGet,
      schemaPath: '/api/v1/notes',
      params: {},
      options: {} as never,
      id: '3',
    });
    expect(interactiveGet.headers.get(HEADER_ACTIVITY)).toBe('interactive');

    // Explicit background header (e.g. warmup POST /api/v1/notes/batch) is NEVER overwritten even during recent interaction!
    const warmupBatch = new Request('https://outpost.test/api/v1/notes/batch', {
      method: 'POST',
      headers: { [HEADER_ACTIVITY]: 'background' },
    });
    await mw.onRequest!({
      request: warmupBatch,
      schemaPath: '/api/v1/notes/batch',
      params: {},
      options: {} as never,
      id: '4',
    });
    expect(warmupBatch.headers.get(HEADER_ACTIVITY)).toBe('background');
    expect(warmupBatch.headers.get(HEADER_TAB_ID)).toBe('tab_shared');

    // Close beacon is never tagged interactive.
    const closing = new Request('https://outpost.test/api/v1/auth/shared-session/closing', {
      method: 'POST',
    });
    await mw.onRequest!({
      request: closing,
      schemaPath: '/api/v1/auth/shared-session/closing',
      params: {},
      options: {} as never,
      id: '5',
    });
    expect(closing.headers.get(HEADER_ACTIVITY)).toBeNull();
    expect(closing.headers.get(HEADER_TAB_ID)).toBe('tab_shared');
  });
});
