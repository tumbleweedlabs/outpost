import { afterEach, describe, expect, it, vi } from 'vitest';
import { apiClient } from '../api/client';
import {
  getBrowserTimeZone,
  resetDateTimePreferencesForTests,
  setDateTimePreferences,
} from '../lib/date-time';
import {
  calendarNotificationTag,
  calendarNotificationTarget,
  closeServiceWorkerNotifications,
  isOpenNotificationTarget,
  registerOpenNotificationTarget,
  subscribeCurrentBrowser,
} from './web-push';

afterEach(() => {
  resetDateTimePreferencesForTests();
  vi.restoreAllMocks();
});

describe('calendarNotificationTarget and open target registry', () => {
  it('returns plain event ID for non-recurring events and occurrence-scoped key for recurring events', () => {
    expect(calendarNotificationTarget('')).toBeNull();
    expect(calendarNotificationTarget(null)).toBeNull();
    expect(calendarNotificationTarget('evt_abc')).toBe('evt_abc');
    expect(calendarNotificationTarget('evt_abc', '')).toBe('evt_abc');
    expect(calendarNotificationTarget('evt_abc', '2027-03-10T10:00:00Z')).toBe('calendar:evt_abc:2027-03-10T10:00:00Z');
  });

  it('builds calendar notification tags matching the backend detail endpoint', () => {
    expect(calendarNotificationTag('')).toBeNull();
    expect(calendarNotificationTag('evt_abc')).toBe('outpost-calendar-evt_abc');
    expect(calendarNotificationTag('evt_abc', '2027-03-10T10:00:00Z')).toBe('outpost-calendar-evt_abc-2027-03-10T10:00:00Z');
  });

  it('tracks ref-counted open targets and keeps recurring occurrences isolated', () => {
    const day1 = calendarNotificationTarget('evt_series', '2027-03-10T10:00:00Z');
    const day2 = calendarNotificationTarget('evt_series', '2027-03-11T10:00:00Z');

    const releaseDialog = registerOpenNotificationTarget(day1);
    const releaseToast = registerOpenNotificationTarget(day1);

    expect(isOpenNotificationTarget(day1)).toBe(true);
    expect(isOpenNotificationTarget(day2)).toBe(false);
    expect(isOpenNotificationTarget('evt_series')).toBe(false);

    // Releasing one holder keeps the target open while the second remains mounted.
    releaseDialog();
    expect(isOpenNotificationTarget(day1)).toBe(true);
    // Double-release is a safe no-op.
    releaseDialog();
    expect(isOpenNotificationTarget(day1)).toBe(true);

    releaseToast();
    expect(isOpenNotificationTarget(day1)).toBe(false);
  });

  it('closes matching service worker notifications by tag', async () => {
    const closeMatch = vi.fn();
    const getNotifications = vi.fn(async ({ tag }: { tag?: string }) => (
      tag === 'outpost-calendar-evt_1' ? [{ close: closeMatch }] : []
    ));
    const origNav = globalThis.navigator;
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: {
        serviceWorker: {
          getRegistration: vi.fn(async () => ({ getNotifications })),
        },
      },
    });
    try {
      await closeServiceWorkerNotifications(['outpost-calendar-evt_1', 'outpost-calendar-evt_1', null]);
      expect(getNotifications).toHaveBeenCalledTimes(1);
      expect(getNotifications).toHaveBeenCalledWith({ tag: 'outpost-calendar-evt_1' });
      expect(closeMatch).toHaveBeenCalledTimes(1);
    } finally {
      Object.defineProperty(globalThis, 'navigator', { configurable: true, value: origNav });
    }
  });
});

describe('web-push subscription timezone header', () => {
  it('always records the browser timezone in X-Outpost-Timezone so server calendar_timezone fallback stays accurate per device', async () => {
    const p256dh = new Uint8Array([1, 2, 3, 4]).buffer;
    const auth = new Uint8Array([5, 6, 7, 8]).buffer;
    const subscription = {
      endpoint: 'https://push.example.test/sub/1',
      options: { applicationServerKey: null },
      getKey: (name: string) => (name === 'p256dh' ? p256dh : auth),
      unsubscribe: vi.fn(async () => true),
    };
    const registration = {
      active: {} as ServiceWorker,
      pushManager: {
        getSubscription: vi.fn(async () => subscription),
        subscribe: vi.fn(async () => subscription),
      },
    };
    const origNav = globalThis.navigator;
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: {
        userAgent: 'Mozilla/5.0 Chrome/130.0.0.0',
        serviceWorker: {
          register: vi.fn(async () => registration),
        },
      },
    });

    const getSpy = vi.spyOn(apiClient, 'GET').mockResolvedValue({
      data: { enabled: true, public_key: 'BEl62iUYgUivxIkv69yViEuiBIa-Ib9-SkvMeAtA3LFgDzkrxZJjSgSnfckjBJuBkr3qBUYIHBQFLXYp5Nksh8U' },
      response: new Response(null, { status: 200 }),
    } as never);
    const postSpy = vi.spyOn(apiClient, 'POST').mockResolvedValue({
      data: { id: 'psb_1', current: true, endpoint_hash: 'abc', device_label: 'Chrome', created_at: '2026-12-09T00:00:00Z' },
      response: new Response(null, { status: 201 }),
    } as never);

    try {
      setDateTimePreferences({ timezone: 'Asia/Tokyo' });
      await subscribeCurrentBrowser();
      expect(getSpy).toHaveBeenCalledTimes(1);
      expect(postSpy).toHaveBeenLastCalledWith('/api/v1/push/subscriptions', expect.objectContaining({
        headers: { 'X-Outpost-Timezone': getBrowserTimeZone() },
      }));

      setDateTimePreferences({ timezone: '' });
      await subscribeCurrentBrowser();
      expect(postSpy).toHaveBeenLastCalledWith('/api/v1/push/subscriptions', expect.objectContaining({
        headers: { 'X-Outpost-Timezone': getBrowserTimeZone() },
      }));
    } finally {
      Object.defineProperty(globalThis, 'navigator', { configurable: true, value: origNav });
    }
  });
});
