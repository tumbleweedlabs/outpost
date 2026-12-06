import { describe, expect, it, vi } from 'vitest';
import {
  calendarNotificationTag,
  calendarNotificationTarget,
  closeServiceWorkerNotifications,
  isOpenNotificationTarget,
  registerOpenNotificationTarget,
} from './web-push';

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
