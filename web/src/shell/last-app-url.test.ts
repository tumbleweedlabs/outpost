import { describe, expect, it } from 'vitest';
import type { FrozenAppRouteSnapshot } from './app-activity-context';
import {
  coreAppForPillarPath,
  normalizedAppRouteKey,
  pillarPathForCoreApp,
  recordLastAppUrl,
  resolveAppNavigationTarget,
  type LastUrlByApp,
} from './last-app-url';

function makeSnapshot(
  app: FrozenAppRouteSnapshot['app'],
  pathname: string,
  search: Record<string, unknown> = {},
): FrozenAppRouteSnapshot {
  return {
    app,
    active: true,
    pathname,
    searchStr: JSON.stringify(search),
    params: {},
    search,
    appSearch: search,
    historyKey: 'k1',
  };
}

describe('last-app-url', () => {
  it('maps between CoreAppId and PillarPath cleanly', () => {
    expect(coreAppForPillarPath('/mail')).toBe('mail');
    expect(coreAppForPillarPath('/calendar')).toBe('calendar');
    expect(coreAppForPillarPath('/contacts')).toBe('contacts');
    expect(coreAppForPillarPath('/tasks')).toBe('tasks');
    expect(coreAppForPillarPath('/drive')).toBe('drive');
    expect(coreAppForPillarPath('/notes')).toBe('notes');

    expect(pillarPathForCoreApp('mail')).toBe('/mail');
    expect(pillarPathForCoreApp('calendar')).toBe('/calendar');
    expect(pillarPathForCoreApp('contacts')).toBe('/contacts');
    expect(pillarPathForCoreApp('tasks')).toBe('/tasks');
    expect(pillarPathForCoreApp('drive')).toBe('/drive');
    expect(pillarPathForCoreApp('notes')).toBe('/notes');
  });

  it('records active App URLs in session memory, preserves previous Apps on non-App routes, and strips one-shot params', () => {
    let map: LastUrlByApp = {};

    // Notes with folder + one-shot ?line=42 strips `line` while keeping `in`.
    map = recordLastAppUrl(
      map,
      makeSnapshot('notes', '/notes/itm_123', { in: 'fld_abc', line: 42, q: undefined }),
    );
    expect(map.notes).toEqual({ pathname: '/notes/itm_123', search: { in: 'fld_abc' } });

    // Re-recording an equivalent snapshot preserves referential identity.
    const sameRef = recordLastAppUrl(
      map,
      makeSnapshot('notes', '/notes/itm_123', { in: 'fld_abc', line: 99 }),
    );
    expect(sameRef).toBe(map);

    // Drive folder and Calendar range are recorded faithfully.
    map = recordLastAppUrl(map, makeSnapshot('drive', '/drive', { folder: 'fld_reports' }));
    expect(map.drive).toEqual({ pathname: '/drive', search: { folder: 'fld_reports' } });

    map = recordLastAppUrl(
      map,
      makeSnapshot('calendar', '/calendar', { view: 'week', date: '2026-06-15' }),
    );
    expect(map.calendar).toEqual({
      pathname: '/calendar',
      search: { view: 'week', date: '2026-06-15' },
    });

    // Mail strips one-shot deep-link params (message, folder, mail_view) while keeping q/view/sort.
    map = recordLastAppUrl(
      map,
      makeSnapshot('mail', '/mail', {
        q: 'invoice',
        sort: 'newest',
        message: 'msg_1',
        folder: 'mfl_1',
        mail_view: 'mv_1',
      }),
    );
    expect(map.mail).toEqual({ pathname: '/mail', search: { q: 'invoice', sort: 'newest' } });

    // Contacts strips one-shot reveal/books while keeping contact/q/view.
    map = recordLastAppUrl(
      map,
      makeSnapshot('contacts', '/contacts', { contact: 'cnt_1', reveal: '1', books: 'all' }),
    );
    expect(map.contacts).toEqual({ pathname: '/contacts', search: { contact: 'cnt_1' } });

    // Non-App routes (Settings/Admin -> snapshot === null) leave recorded App URLs untouched.
    const afterSettings = recordLastAppUrl(map, null);
    expect(afterSettings).toBe(map);
  });

  it('returns saved lastUrlByApp with resetScroll: false when switching Apps, and resets on active Rail re-click', () => {
    const lastUrlByApp: LastUrlByApp = {
      notes: { pathname: '/notes/itm_alpha', search: { in: 'fld_work' } },
      drive: { pathname: '/drive', search: { folder: 'fld_reports' } },
      calendar: { pathname: '/calendar', search: { view: 'month', date: '2026-08-01' } },
      mail: { pathname: '/mail', search: { q: 'cabin' } },
    };

    // Switching from Mail -> Notes returns directly to the active Note without resetting scroll.
    expect(
      resolveAppNavigationTarget({
        targetApp: 'notes',
        activeApp: 'mail',
        lastUrlByApp,
        allowActiveReset: true,
      }),
    ).toEqual({
      to: '/notes/itm_alpha',
      search: { in: 'fld_work' },
      resetScroll: false,
      isActiveReset: false,
    });

    // Returning from Settings/Admin (activeApp === null) -> Drive returns directly to the active Drive folder.
    expect(
      resolveAppNavigationTarget({
        targetApp: 'drive',
        activeApp: null,
        lastUrlByApp,
        allowActiveReset: true,
      }),
    ).toEqual({
      to: '/drive',
      search: { folder: 'fld_reports' },
      resetScroll: false,
      isActiveReset: false,
    });

    // Switching to an unvisited App opens its root route cleanly.
    expect(
      resolveAppNavigationTarget({
        targetApp: 'tasks',
        activeApp: 'mail',
        lastUrlByApp,
        allowActiveReset: true,
      }),
    ).toEqual({
      to: '/tasks',
      search: undefined,
      resetScroll: true,
      isActiveReset: false,
    });

    // Re-clicking the already-active App icon in Navigation Rail resets to root + scrolls to top.
    expect(
      resolveAppNavigationTarget({
        targetApp: 'drive',
        activeApp: 'drive',
        lastUrlByApp,
        allowActiveReset: true,
      }),
    ).toEqual({
      to: '/drive',
      search: {},
      resetScroll: true,
      isActiveReset: true,
    });

    expect(
      resolveAppNavigationTarget({
        targetApp: 'calendar',
        activeApp: 'calendar',
        lastUrlByApp,
        allowActiveReset: true,
      }),
    ).toEqual({
      to: '/calendar',
      search: {},
      resetScroll: true,
      isActiveReset: true,
    });

    // Pressing Alt+Shift+<letter> for the already-active App does NOT reset it.
    expect(
      resolveAppNavigationTarget({
        targetApp: 'notes',
        activeApp: 'notes',
        lastUrlByApp,
        allowActiveReset: false,
      }),
    ).toBeNull();
  });

  it('produces identical normalizedAppRouteKey with or without one-shot jump params', () => {
    const withLine = makeSnapshot('notes', '/notes/itm_1', { in: 'fld_1', line: 12 });
    const withoutLine = makeSnapshot('notes', '/notes/itm_1', { in: 'fld_1' });
    const otherNote = makeSnapshot('notes', '/notes/itm_2', { in: 'fld_1' });

    expect(normalizedAppRouteKey(withLine)).toBe(normalizedAppRouteKey(withoutLine));
    expect(normalizedAppRouteKey(withLine)).not.toBe(normalizedAppRouteKey(otherNote));
  });
});
