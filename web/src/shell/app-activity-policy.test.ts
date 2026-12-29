import { describe, expect, it, vi } from 'vitest';
import {
  CONSTRAINED_ACTIVITY_SLOT_LIMIT,
  DESKTOP_ACTIVITY_SLOT_LIMIT,
  isLowMemoryDevice,
  matchCoreAppFromMatches,
  resolveActivitySlotLimit,
  scheduleIdleAppPreload,
  shouldIdlePreloadAppChunks,
  snapshotsEqual,
  touchMountedApps,
  type IdleWindowLike,
} from './app-activity-policy';

describe('app-activity-policy', () => {
  it('caps live Activity slots to 3 on phone or low-RAM browsers (deviceMemory <= 4) and 6 on desktop', () => {
    expect(isLowMemoryDevice(undefined)).toBe(false);
    expect(isLowMemoryDevice({})).toBe(false);
    expect(isLowMemoryDevice({ deviceMemory: 8 })).toBe(false);
    expect(isLowMemoryDevice({ deviceMemory: 4 })).toBe(true);
    expect(isLowMemoryDevice({ deviceMemory: 2 })).toBe(true);
    expect(isLowMemoryDevice({ deviceMemory: 0.5 })).toBe(true);

    expect(resolveActivitySlotLimit(false, { deviceMemory: 8 })).toBe(DESKTOP_ACTIVITY_SLOT_LIMIT);
    expect(resolveActivitySlotLimit(false, {})).toBe(DESKTOP_ACTIVITY_SLOT_LIMIT);
    expect(resolveActivitySlotLimit(true, { deviceMemory: 16 })).toBe(
      CONSTRAINED_ACTIVITY_SLOT_LIMIT,
    );
    expect(resolveActivitySlotLimit(false, { deviceMemory: 4 })).toBe(
      CONSTRAINED_ACTIVITY_SLOT_LIMIT,
    );
    expect(resolveActivitySlotLimit(true, { deviceMemory: 2 })).toBe(
      CONSTRAINED_ACTIVITY_SLOT_LIMIT,
    );
  });

  it('tracks MRU order and evicts the least-recently-used hidden Apps when exceeding the slot cap', () => {
    let mounted = touchMountedApps([], 'mail', 3);
    expect(mounted).toEqual(['mail']);

    mounted = touchMountedApps(mounted, 'calendar', 3);
    expect(mounted).toEqual(['calendar', 'mail']);

    mounted = touchMountedApps(mounted, 'notes', 3);
    expect(mounted).toEqual(['notes', 'calendar', 'mail']);

    // Re-visiting mail promotes it to MRU so calendar becomes the oldest.
    mounted = touchMountedApps(mounted, 'mail', 3);
    expect(mounted).toEqual(['mail', 'notes', 'calendar']);

    // Visiting a 4th App evicts calendar (least recently used), keeping mail, notes, and drive.
    mounted = touchMountedApps(mounted, 'drive', 3);
    expect(mounted).toEqual(['drive', 'mail', 'notes']);

    // Visiting Settings (activeApp = null) keeps the 3 MRU Apps intact.
    mounted = touchMountedApps(mounted, null, 3);
    expect(mounted).toEqual(['drive', 'mail', 'notes']);

    // Resizing from desktop (6 mounted) down to phone (cap 3) trims oldest 3.
    const desktopMounted = ['drive', 'notes', 'tasks', 'contacts', 'calendar', 'mail'] as const;
    expect(touchMountedApps(desktopMounted, 'drive', 3)).toEqual(['drive', 'notes', 'tasks']);
  });

  it('skips idle chunk preloading on saveData or 2g/slow-2g connections', () => {
    expect(shouldIdlePreloadAppChunks(undefined)).toBe(true);
    expect(shouldIdlePreloadAppChunks({})).toBe(true);
    expect(
      shouldIdlePreloadAppChunks({ connection: { saveData: false, effectiveType: '4g' } }),
    ).toBe(true);
    expect(
      shouldIdlePreloadAppChunks({ connection: { saveData: false, effectiveType: '3g' } }),
    ).toBe(true);
    expect(
      shouldIdlePreloadAppChunks({ connection: { saveData: true, effectiveType: '4g' } }),
    ).toBe(false);
    expect(
      shouldIdlePreloadAppChunks({ connection: { saveData: false, effectiveType: '2g' } }),
    ).toBe(false);
    expect(
      shouldIdlePreloadAppChunks({ connection: { saveData: false, effectiveType: 'slow-2g' } }),
    ).toBe(false);
  });

  it('idle-preloads the other 5 App chunks sequentially via requestIdleCallback and supports cancellation', async () => {
    const idleCallbacks: Array<() => void> = [];
    let rafCallback: FrameRequestCallback | null = null;
    const preloaded: string[] = [];

    const fakeWin: IdleWindowLike = {
      requestAnimationFrame: (cb) => {
        rafCallback = cb;
        return 1;
      },
      cancelAnimationFrame: vi.fn(),
      requestIdleCallback: (cb) => {
        idleCallbacks.push(() => cb({ didTimeout: false, timeRemaining: () => 50 }));
        return idleCallbacks.length;
      },
      cancelIdleCallback: vi.fn(),
      setTimeout,
      clearTimeout,
    };

    const cancel = scheduleIdleAppPreload({
      activeApp: 'mail',
      preload: async (app) => {
        preloaded.push(app);
      },
      shouldPreload: () => true,
      win: fakeWin,
    });

    expect(preloaded).toEqual([]);
    expect(rafCallback).not.toBeNull();
    rafCallback!(0);
    expect(idleCallbacks).toHaveLength(1);

    // Drain all 5 idle steps.
    for (let i = 0; i < 5; i += 1) {
      expect(idleCallbacks.length).toBe(1);
      idleCallbacks.shift()!();
      for (let tick = 0; tick < 6; tick += 1) {
        await Promise.resolve();
      }
    }

    expect(preloaded).toEqual(['calendar', 'contacts', 'tasks', 'notes', 'drive']);
    cancel();
  });

  it('does not schedule idle preload when shouldPreload is false', () => {
    const requestIdleCallback = vi.fn();
    const requestAnimationFrame = vi.fn();
    const cancel = scheduleIdleAppPreload({
      activeApp: 'notes',
      preload: vi.fn(),
      shouldPreload: () => false,
      win: {
        requestAnimationFrame,
        requestIdleCallback,
        setTimeout,
        clearTimeout,
      },
    });
    expect(requestAnimationFrame).not.toHaveBeenCalled();
    expect(requestIdleCallback).not.toHaveBeenCalled();
    cancel();
  });

  it('matches the six core Apps and leaves Settings, Admin, and redirect/handler routes on Outlet', () => {
    const noteMatch = matchCoreAppFromMatches(
      [
        { fullPath: '/', pathname: '/', params: {}, search: {} },
        { fullPath: '/notes', pathname: '/notes', params: {}, search: { in: 'fld_1' } },
        {
          fullPath: '/notes/$noteId',
          pathname: '/notes/itm_9',
          params: { noteId: 'itm_9' },
          search: { in: 'fld_1', line: 42 },
        },
      ],
      {
        pathname: '/notes/itm_9',
        searchStr: '?in=fld_1&line=42',
        search: { in: 'fld_1', line: 42 },
        state: { __TSR_key: 'k1' },
      },
    );
    expect(noteMatch).toEqual({
      app: 'notes',
      active: true,
      pathname: '/notes/itm_9',
      searchStr: '{"in":"fld_1","line":42}',
      params: { noteId: 'itm_9' },
      search: { in: 'fld_1', line: 42 },
      appSearch: { in: 'fld_1' },
      historyKey: 'k1',
    });

    // Pending transition (Mail -> Calendar): `location` is already /calendar while `matches` and `resolvedLocation` are still /mail.
    const pendingMail = matchCoreAppFromMatches(
      [{ fullPath: '/mail', pathname: '/mail', params: {}, search: {} }],
      { pathname: '/calendar', searchStr: '', search: {}, state: { __TSR_key: 'cal-key' } },
      { pathname: '/mail', searchStr: '', search: {}, state: { __TSR_key: 'mail-key' } },
    );
    expect(pendingMail).toMatchObject({ app: 'mail', pathname: '/mail', historyKey: 'mail-key' });

    // Rendering commit (Mail -> Calendar): `matches` and `location` are /calendar while `resolvedLocation` is still /mail.
    const renderingCal = matchCoreAppFromMatches(
      [{ fullPath: '/calendar', pathname: '/calendar', params: {}, search: {} }],
      { pathname: '/calendar', searchStr: '', search: {}, state: { __TSR_key: 'cal-key' } },
      { pathname: '/mail', searchStr: '', search: {}, state: { __TSR_key: 'mail-key' } },
    );
    expect(renderingCal).toMatchObject({
      app: 'calendar',
      pathname: '/calendar',
      historyKey: 'cal-key',
    });

    // Handler / redirect / Settings / Admin routes must NOT match a core App slot.
    expect(
      matchCoreAppFromMatches(
        [{ fullPath: '/mail/compose', params: {}, search: { mailto: 'mailto:a@b.test' } }],
        { pathname: '/mail/compose', searchStr: '?mailto=mailto:a@b.test' },
      ),
    ).toBeNull();
    expect(
      matchCoreAppFromMatches(
        [{ fullPath: '/calendar/subscribe', params: {}, search: { url: 'webcal://x' } }],
        { pathname: '/calendar/subscribe', searchStr: '?url=webcal://x' },
      ),
    ).toBeNull();
    expect(
      matchCoreAppFromMatches(
        [
          { fullPath: '/settings', params: {}, search: {} },
          { fullPath: '/settings/mail', params: {}, search: {} },
        ],
        { pathname: '/settings/mail', searchStr: '' },
      ),
    ).toBeNull();
    expect(
      matchCoreAppFromMatches(
        [
          { fullPath: '/admin', params: {}, search: {} },
          { fullPath: '/admin/logs', params: {}, search: {} },
        ],
        { pathname: '/admin/logs', searchStr: '' },
      ),
    ).toBeNull();
  });

  it('compares frozen route snapshots accurately', () => {
    const a = {
      app: 'tasks' as const,
      active: true,
      pathname: '/tasks/T-1',
      searchStr: '?tags=work',
      params: { taskRef: 'T-1' },
      search: { tags: ['work'] },
      appSearch: { tags: ['work'] },
      historyKey: 'h1',
    };
    const b = { ...a, search: { tags: ['work'] }, appSearch: { tags: ['work'] } };
    const c = { ...a, search: { tags: ['home'] }, appSearch: { tags: ['home'] } };
    expect(snapshotsEqual(a, b)).toBe(true);
    expect(snapshotsEqual(a, c)).toBe(false);
  });
});
