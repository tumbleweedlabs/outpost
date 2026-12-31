import { MutationObserver, type InfiniteData, type QueryClient } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { apiClient } from '../api/client';
import type { components } from '../api/schema';
import type { CalendarOccurrencesResult } from '../cache/calendar-range';
import { calendarOccurrencesQueryKey } from '../cache/prefetch-calendar';
import { attachQueryPersistence } from '../cache/query-persistence';
import type { UserCacheStore } from '../cache/types';
import type { ToastOptions } from '../components/ui/toast';
import { bindProductionSessionForTest, flushMicrotasks } from '../session/test-helpers';
import type { CalendarEvent } from './dates';
import {
  canOptimisticallyChangeGridTime,
  computeOptimisticGridTimes,
  createEmptyCalendarTrashMutationOptions,
  createPermanentDeleteCalendarEventMutationOptions,
  executeOptimisticGridTimeChange,
  executeOptimisticQuickCreate,
  isOptimisticCalendarEventID,
  resolveGridTimeChangeRoute,
} from './optimistic';

type EventDocument = components['schemas']['CalendarEventDocument'];

const USER_ID = 'usr_opt_cal';
const TZ = 'UTC';

function makeEvent(overrides: Partial<CalendarEvent> = {}): CalendarEvent {
  return {
    id: 'evt_1',
    calendar_id: 'cal_personal',
    summary: 'Focus block',
    start: '2026-12-24T09:00:00Z',
    end: '2026-12-24T10:00:00Z',
    editable_start: true,
    recurring: false,
    has_guests: false,
    etag: 'W/"1"',
    ...overrides,
  };
}

function makeDoc(overrides: Partial<EventDocument> = {}): EventDocument {
  return {
    id: 'evt_1',
    calendar_id: 'cal_personal',
    summary: 'Focus block',
    start: '2026-12-24T09:00:00Z',
    end: '2026-12-24T10:00:00Z',
    wall_start: '2026-12-24T09:00:00',
    wall_end: '2026-12-24T10:00:00',
    timezone: 'UTC',
    end_timezone: 'UTC',
    editable_start: true,
    recurring: false,
    has_guests: false,
    attendees: [],
    alarm_offsets: [],
    other_alarms: 0,
    availability: 'busy',
    can_counter: false,
    icalendar: '',
    etag: 'W/"1"',
    ...overrides,
  };
}

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('Calendar optimistic mutations with rollback and server-confirmed boundaries', () => {
  let bound: ReturnType<typeof bindProductionSessionForTest>;
  let store: UserCacheStore;
  let queryClient: QueryClient;
  let detach: () => void;

  const flushCache = async () => {
    await flushMicrotasks();
    await store.flush();
  };

  beforeEach(async () => {
    bound = bindProductionSessionForTest({ userID: USER_ID });
    store = bound.store;
    queryClient = bound.queryClient;
    await store.open();
    detach = attachQueryPersistence(queryClient, store);
  });

  afterEach(() => {
    detach();
    bound.cleanup();
    queryClient.clear();
    vi.restoreAllMocks();
  });

  it('allows optimistic drag/resize only for solo non-recurring events and keeps invitations/attendee events server-confirmed', () => {
    // Solo local event -> eligible.
    expect(canOptimisticallyChangeGridTime(makeEvent())).toBe(true);
    // Recurring event -> must ask scope (server-confirmed).
    expect(canOptimisticallyChangeGridTime(makeEvent({ recurring: true }))).toBe(false);
    // Event with external guests -> strictly server-confirmed!
    expect(canOptimisticallyChangeGridTime(makeEvent({ has_guests: true }))).toBe(false);
    // Received invitation (has_guests=false, participation set, no cached doc proving organizer=self) -> strictly server-confirmed!
    expect(
      canOptimisticallyChangeGridTime(
        makeEvent({ has_guests: false, participation: 'needs_action' }),
      ),
    ).toBe(false);
    expect(
      canOptimisticallyChangeGridTime(makeEvent({ has_guests: false, participation: 'accepted' })),
    ).toBe(false);
    // Unprojected source timezone -> server-confirmed.
    expect(canOptimisticallyChangeGridTime(makeEvent({ start_zone: 'Mars/Phobos' }))).toBe(false);
    // Synced solo event whose cached EventDocument proves organizer=self and 0 external guests -> eligible.
    const syncedSoloDoc = makeDoc({
      has_guests: false,
      participation: 'accepted',
      organizer: 'me@example.com',
      attendee_statuses: [{ email: 'me@example.com', status: 'accepted', is_self: true }],
    });
    expect(
      canOptimisticallyChangeGridTime(
        makeEvent({ has_guests: false, participation: 'accepted' }),
        syncedSoloDoc,
      ),
    ).toBe(true);
    // Cached EventDocument with external attendees blocks optimistic move even if occurrence omitted has_guests.
    const docWithGuests = makeDoc({
      has_guests: true,
      attendees: ['bob@example.com'],
    });
    expect(
      canOptimisticallyChangeGridTime(makeEvent({ has_guests: undefined }), docWithGuests),
    ).toBe(false);
    // Unknown guest status (has_guests === undefined) without a matching cached document
    // must return false so local non-recurring drags route through gridTimeChangePending pre-flight.
    expect(canOptimisticallyChangeGridTime(makeEvent({ has_guests: undefined }))).toBe(false);
    // Stale cached solo document (ETag mismatch) does not override unknown guest status.
    expect(
      canOptimisticallyChangeGridTime(
        makeEvent({ has_guests: undefined, etag: 'W/"2"' }),
        makeDoc({ has_guests: false, etag: 'W/"1"' }),
      ),
    ).toBe(false);
    // Matching cached solo document proves guest-free even if occurrence omitted has_guests.
    expect(
      canOptimisticallyChangeGridTime(
        makeEvent({ has_guests: undefined, etag: 'W/"1"' }),
        makeDoc({ has_guests: false, etag: 'W/"1"' }),
      ),
    ).toBe(true);
  });

  it('routes grid drags across ignore, session pre-flight, optimistic solo, and zero-dialog direct paths', () => {
    const localCal = { id: 'cal_personal', read_only: false };
    const syncedCal = { id: 'cal_google', read_only: false, sync_connection_id: 'scn_google' };
    const baseParams = {
      event: makeEvent(),
      calendar: localCal,
      ownEmails: ['alice@example.test'],
      sendersFailed: false,
      pageBusy: false,
      sessionActiveKind: 'idle',
      replacePromptOpen: false,
      calendarFormOpen: false,
      taskOverlayOpen: false,
    };

    // Guards ignore drags whenever busy, non-idle session, task/calendar/replace overlay, read-only, or optimistic ID.
    expect(resolveGridTimeChangeRoute({ ...baseParams, pageBusy: true })).toBe('ignore');
    expect(resolveGridTimeChangeRoute({ ...baseParams, sessionActiveKind: 'details' })).toBe(
      'ignore',
    );
    expect(
      resolveGridTimeChangeRoute({ ...baseParams, sessionActiveKind: 'gridTimeChangePending' }),
    ).toBe('ignore');
    expect(resolveGridTimeChangeRoute({ ...baseParams, replacePromptOpen: true })).toBe('ignore');
    expect(resolveGridTimeChangeRoute({ ...baseParams, calendarFormOpen: true })).toBe('ignore');
    expect(resolveGridTimeChangeRoute({ ...baseParams, taskOverlayOpen: true })).toBe('ignore');
    expect(
      resolveGridTimeChangeRoute({
        ...baseParams,
        calendar: { id: 'cal_personal', read_only: true },
      }),
    ).toBe('ignore');
    expect(
      resolveGridTimeChangeRoute({
        ...baseParams,
        event: makeEvent({ id: 'optimistic-event-1' }),
      }),
    ).toBe('ignore');

    // Recurring events always enter session editScope.
    expect(
      resolveGridTimeChangeRoute({ ...baseParams, event: makeEvent({ recurring: true }) }),
    ).toBe('session');

    // Known guest-free solo event takes optimistic fast path.
    expect(resolveGridTimeChangeRoute(baseParams)).toBe('optimistic');

    // Local non-recurring event with guests or unknown guest status enters gridTimeChangePending pre-flight.
    expect(
      resolveGridTimeChangeRoute({ ...baseParams, event: makeEvent({ has_guests: true }) }),
    ).toBe('session');
    expect(
      resolveGridTimeChangeRoute({ ...baseParams, event: makeEvent({ has_guests: undefined }) }),
    ).toBe('session');

    // Local known Received Invitation takes zero-dialog direct path ONLY when ownEmails has settled.
    const receivedDoc = makeDoc({
      has_guests: true,
      participation: 'accepted',
      organizer: 'ada@example.test',
      attendees: ['ada@example.test', 'alice@example.test'],
    });
    expect(
      resolveGridTimeChangeRoute({
        ...baseParams,
        event: makeEvent({ has_guests: true, participation: 'accepted' }),
        cachedDocument: receivedDoc,
      }),
    ).toBe('direct');
    // While ownEmails is still loading or failed, fall back to session pre-flight so identities settle.
    expect(
      resolveGridTimeChangeRoute({
        ...baseParams,
        event: makeEvent({ has_guests: true, participation: 'accepted' }),
        cachedDocument: receivedDoc,
        ownEmails: undefined,
      }),
    ).toBe('session');
    expect(
      resolveGridTimeChangeRoute({
        ...baseParams,
        event: makeEvent({ has_guests: true, participation: 'accepted' }),
        cachedDocument: receivedDoc,
        sendersFailed: true,
      }),
    ).toBe('session');
    // Local 1-on-1 Received Invitation (has_guests: false, participation set) takes zero-dialog direct path.
    expect(
      resolveGridTimeChangeRoute({
        ...baseParams,
        event: makeEvent({ has_guests: false, participation: 'accepted' }),
      }),
    ).toBe('direct');

    // Synced non-recurring event with guests or unknown guest status stays on zero-dialog direct path.
    expect(
      resolveGridTimeChangeRoute({
        ...baseParams,
        calendar: syncedCal,
        event: makeEvent({ calendar_id: syncedCal.id, has_guests: true }),
      }),
    ).toBe('direct');
    expect(
      resolveGridTimeChangeRoute({
        ...baseParams,
        calendar: syncedCal,
        event: makeEvent({ calendar_id: syncedCal.id, has_guests: undefined }),
      }),
    ).toBe('direct');
  });

  it('moves a solo event immediately in QueryClient and IndexedDB before GET/PATCH resolves, then commits server result', async () => {
    const ev = makeEvent();
    const weekKey = calendarOccurrencesQueryKey(USER_ID, '2026-12-20', '2026-12-27', TZ);
    const warmKey = calendarOccurrencesQueryKey(USER_ID, '2026-06-28', '2027-06-28', TZ);
    queryClient.setQueryData<CalendarOccurrencesResult>(weekKey, {
      items: [ev],
      incomplete: false,
    });
    queryClient.setQueryData<CalendarOccurrencesResult>(warmKey, {
      items: [ev],
      incomplete: false,
    });
    await store.putRecord({
      app: 'calendar',
      entityType: 'event',
      id: `${ev.id}:${ev.start}`,
      tier: 'core_metadata',
      data: ev,
    });
    await flushCache();

    const getDef = createDeferred<EventDocument>();
    const patchDef = createDeferred<EventDocument>();
    const getEvent = vi.fn(() => getDef.promise);
    const patchTiming = vi.fn(() => patchDef.promise);
    const toasts: ToastOptions[] = [];

    const run = executeOptimisticGridTimeChange({
      queryClient,
      userID: USER_ID,
      event: ev,
      timeChange: { kind: 'move', start: '2026-12-24T11:30:00' },
      viewZone: TZ,
      getEvent,
      patchTiming,
      onToast: (t) => toasts.push(t),
    });

    // IMMEDIATELY updated on screen & in both occurrence caches BEFORE GET even resolves!
    expect(queryClient.getQueryData<CalendarOccurrencesResult>(weekKey)?.items[0]).toMatchObject({
      id: 'evt_1',
      start: '2026-12-24T11:30:00Z',
      end: '2026-12-24T12:30:00Z',
    });
    expect(queryClient.getQueryData<CalendarOccurrencesResult>(warmKey)?.items[0]).toMatchObject({
      start: '2026-12-24T11:30:00Z',
      end: '2026-12-24T12:30:00Z',
    });

    await flushCache();
    expect(
      await store.getRecord('calendar', 'event', 'evt_1:2026-12-24T09:00:00Z'),
    ).toBeUndefined();
    expect(
      (await store.getRecord<CalendarEvent>('calendar', 'event', 'evt_1:2026-12-24T11:30:00Z'))
        ?.data.end,
    ).toBe('2026-12-24T12:30:00Z');

    // Resolve GET -> PATCH.
    getDef.resolve(makeDoc());
    const updatedDoc = makeDoc({
      start: '2026-12-24T11:30:00Z',
      end: '2026-12-24T12:30:00Z',
      wall_start: '2026-12-24T11:30:00',
      wall_end: '2026-12-24T12:30:00',
      etag: 'W/"2"',
    });
    patchDef.resolve(updatedDoc);
    await run;

    expect(queryClient.getQueryData<CalendarOccurrencesResult>(weekKey)?.items[0]?.etag).toBe(
      'W/"2"',
    );
    expect(toasts.some((t) => t.message === 'Event moved' && t.action?.label === 'Undo')).toBe(
      true,
    );
  });

  it('rolls back solo event resize and shows error toast in QueryClient and IndexedDB when server rejects', async () => {
    const ev = makeEvent();
    const weekKey = calendarOccurrencesQueryKey(USER_ID, '2026-12-20', '2026-12-27', TZ);
    queryClient.setQueryData<CalendarOccurrencesResult>(weekKey, {
      items: [ev],
      incomplete: false,
    });
    await store.putRecord({
      app: 'calendar',
      entityType: 'event',
      id: `${ev.id}:${ev.start}`,
      tier: 'core_metadata',
      data: ev,
    });
    await flushCache();

    const patchDef = createDeferred<EventDocument>();
    const toasts: ToastOptions[] = [];

    const run = executeOptimisticGridTimeChange({
      queryClient,
      userID: USER_ID,
      event: ev,
      timeChange: { kind: 'resize', end: '2026-12-24T12:00:00' },
      viewZone: TZ,
      getEvent: async () => makeDoc(),
      patchTiming: () => patchDef.promise,
      onToast: (t) => toasts.push(t),
    });

    // Immediate optimistic resize.
    expect(queryClient.getQueryData<CalendarOccurrencesResult>(weekKey)?.items[0]?.end).toBe(
      '2026-12-24T12:00:00Z',
    );

    // Server rejects.
    patchDef.reject(new Error('Conflict: server rejected resize'));
    await run;
    await flushCache();

    // Cleanly rolled back in QueryClient and IndexedDB + error toast shown.
    expect(queryClient.getQueryData<CalendarOccurrencesResult>(weekKey)?.items[0]).toMatchObject({
      start: '2026-12-24T09:00:00Z',
      end: '2026-12-24T10:00:00Z',
    });
    expect(
      (await store.getRecord<CalendarEvent>('calendar', 'event', 'evt_1:2026-12-24T09:00:00Z'))
        ?.data.end,
    ).toBe('2026-12-24T10:00:00Z');
    expect(toasts).toContainEqual(
      expect.objectContaining({
        message: 'Could not resize event',
        detail: 'Conflict: server rejected resize',
        tone: 'error',
      }),
    );
  });

  it('handles rapid consecutive drags on the same solo event without stale rollback or ETag collision', async () => {
    const ev = makeEvent();
    const weekKey = calendarOccurrencesQueryKey(USER_ID, '2026-12-20', '2026-12-27', TZ);
    queryClient.setQueryData<CalendarOccurrencesResult>(weekKey, {
      items: [ev],
      incomplete: false,
    });

    const p1 = createDeferred<EventDocument>();
    const p2 = createDeferred<EventDocument>();
    const seenETags: string[] = [];
    const patchTiming = vi
      .fn()
      .mockImplementationOnce((sel: CalendarEvent) => {
        seenETags.push(sel.etag);
        return p1.promise;
      })
      .mockImplementationOnce((sel: CalendarEvent) => {
        seenETags.push(sel.etag);
        return p2.promise;
      });
    const getEvent = vi.fn(async () => makeDoc());
    const toasts: ToastOptions[] = [];

    // Drag 1: 09:00 -> 11:00
    const r1 = executeOptimisticGridTimeChange({
      queryClient,
      userID: USER_ID,
      event: ev,
      timeChange: { kind: 'move', start: '2026-12-24T11:00:00' },
      viewZone: TZ,
      getEvent,
      patchTiming,
      onToast: (t) => toasts.push(t),
    });

    const afterDrag1 = queryClient.getQueryData<CalendarOccurrencesResult>(weekKey)!.items[0]!;
    expect(afterDrag1.start).toBe('2026-12-24T11:00:00Z');

    // Drag 2 starts immediately while Drag 1 is still in flight: 11:00 -> 14:00
    const r2 = executeOptimisticGridTimeChange({
      queryClient,
      userID: USER_ID,
      event: afterDrag1,
      timeChange: { kind: 'move', start: '2026-12-24T14:00:00' },
      viewZone: TZ,
      getEvent,
      patchTiming,
      onToast: (t) => toasts.push(t),
    });
    expect(queryClient.getQueryData<CalendarOccurrencesResult>(weekKey)!.items[0]!.start).toBe(
      '2026-12-24T14:00:00Z',
    );

    // Drag 1 succeeds with new ETag W/"2" -> must NOT flash UI back to 11:00, and chains W/"2" to Drag 2!
    const docAfter1 = makeDoc({
      start: '2026-12-24T11:00:00Z',
      end: '2026-12-24T12:00:00Z',
      wall_start: '2026-12-24T11:00:00',
      wall_end: '2026-12-24T12:00:00',
      etag: 'W/"2"',
    });
    p1.resolve(docAfter1);
    await r1;
    expect(queryClient.getQueryData<CalendarOccurrencesResult>(weekKey)!.items[0]!.start).toBe(
      '2026-12-24T14:00:00Z',
    );

    // Wait for Drag 2 to invoke patchTiming with chained ETag W/"2".
    await vi.waitFor(() => expect(seenETags).toEqual(['W/"1"', 'W/"2"']));

    // Now Drag 2 fails -> rolls back to Drag 1's committed 11:00 (NOT pre-Drag-1 09:00)!
    p2.reject(new Error('network timeout'));
    await r2;

    expect(queryClient.getQueryData<CalendarOccurrencesResult>(weekKey)!.items[0]).toMatchObject({
      start: '2026-12-24T11:00:00Z',
      end: '2026-12-24T12:00:00Z',
      etag: 'W/"2"',
    });
    expect(toasts).toContainEqual(
      expect.objectContaining({
        message: 'Could not move event',
        detail: 'network timeout',
        tone: 'error',
      }),
    );
  });

  it('does not clobber Drag 2 when older Drag 1 fails while Drag 2 is in flight', async () => {
    const ev = makeEvent();
    const weekKey = calendarOccurrencesQueryKey(USER_ID, '2026-12-20', '2026-12-27', TZ);
    queryClient.setQueryData<CalendarOccurrencesResult>(weekKey, {
      items: [ev],
      incomplete: false,
    });

    const p1 = createDeferred<EventDocument>();
    const p2 = createDeferred<EventDocument>();
    const patchTiming = vi
      .fn()
      .mockImplementationOnce(() => p1.promise)
      .mockImplementationOnce(() => p2.promise);

    const r1 = executeOptimisticGridTimeChange({
      queryClient,
      userID: USER_ID,
      event: ev,
      timeChange: { kind: 'move', start: '2026-12-24T11:00:00' },
      viewZone: TZ,
      getEvent: async () => makeDoc(),
      patchTiming,
      onToast: () => {},
    });
    const afterDrag1 = queryClient.getQueryData<CalendarOccurrencesResult>(weekKey)!.items[0]!;
    const r2 = executeOptimisticGridTimeChange({
      queryClient,
      userID: USER_ID,
      event: afterDrag1,
      timeChange: { kind: 'move', start: '2026-12-24T15:00:00' },
      viewZone: TZ,
      getEvent: async () => makeDoc(),
      patchTiming,
      onToast: () => {},
    });

    // Older Drag 1 fails -> must NOT roll back to 09:00 because Drag 2 (15:00) superseded it!
    p1.reject(new Error('transient error'));
    await r1;
    expect(queryClient.getQueryData<CalendarOccurrencesResult>(weekKey)!.items[0]!.start).toBe(
      '2026-12-24T15:00:00Z',
    );

    // Drag 2 succeeds -> confirmed at 15:00!
    p2.resolve(
      makeDoc({
        start: '2026-12-24T15:00:00Z',
        end: '2026-12-24T16:00:00Z',
        wall_start: '2026-12-24T15:00:00',
        wall_end: '2026-12-24T16:00:00',
        etag: 'W/"2"',
      }),
    );
    await r2;
    expect(queryClient.getQueryData<CalendarOccurrencesResult>(weekKey)!.items[0]).toMatchObject({
      start: '2026-12-24T15:00:00Z',
      end: '2026-12-24T16:00:00Z',
      etag: 'W/"2"',
    });
  });

  it('optimistically quick-creates an event immediately, swaps in real ID on success, and rolls back with error toast on failure', async () => {
    const weekKey = calendarOccurrencesQueryKey(USER_ID, '2026-12-20', '2026-12-27', TZ);
    queryClient.setQueryData<CalendarOccurrencesResult>(weekKey, { items: [], incomplete: false });

    const createDef = createDeferred<EventDocument>();
    const createBodies: unknown[] = [];
    const onCreated = vi.fn();
    const toasts: ToastOptions[] = [];

    const handle = executeOptimisticQuickCreate({
      queryClient,
      userID: USER_ID,
      draft: {
        summary: 'Coffee chat',
        calendar_id: 'cal_personal',
        day: '2026-12-24',
        start: 10 * 60,
        end: 11 * 60,
        allDay: false,
        location: 'Victrola Coffee Roasters',
      },
      viewZone: TZ,
      createEvent: (body) => {
        createBodies.push(body);
        return createDef.promise;
      },
      onCreated,
      onToast: (t) => toasts.push(t),
    });

    expect(createBodies[0]).toMatchObject({
      summary: 'Coffee chat',
      location: 'Victrola Coffee Roasters',
    });

    // Immediately visible in occurrences cache before POST resolves, and NOT leaked into IDB `records` pre-commit (L3)!
    expect(isOptimisticCalendarEventID(handle.tempID)).toBe(true);
    const during = queryClient.getQueryData<CalendarOccurrencesResult>(weekKey)!.items;
    expect(during).toHaveLength(1);
    expect(during[0]).toMatchObject({
      id: handle.tempID,
      summary: 'Coffee chat',
      start: '2026-12-24T10:00:00Z',
      end: '2026-12-24T11:00:00Z',
    });

    await flushCache();
    expect(
      await store.getRecord<CalendarEvent>(
        'calendar',
        'event',
        `${handle.tempID}:2026-12-24T10:00:00Z`,
      ),
    ).toBeUndefined();

    // Server confirms -> swaps tempID for real server ID, deduplicating if SSE/refetch already added it (L2).
    const serverDoc = makeDoc({
      id: 'evt_real_42',
      summary: 'Coffee chat',
      start: '2026-12-24T10:00:00Z',
      end: '2026-12-24T11:00:00Z',
      etag: 'W/"1"',
    });
    queryClient.setQueryData<CalendarOccurrencesResult>(weekKey, (cur) => ({
      items: [
        ...(cur?.items ?? []),
        makeEvent({
          id: 'evt_real_42',
          summary: 'Coffee chat',
          start: '2026-12-24T10:00:00Z',
          end: '2026-12-24T11:00:00Z',
        }),
      ],
      incomplete: false,
    }));
    createDef.resolve(serverDoc);
    await handle.promise;
    await flushCache();

    expect(onCreated).toHaveBeenCalledWith(serverDoc, handle.tempID);
    const afterCommit = queryClient.getQueryData<CalendarOccurrencesResult>(weekKey)!.items;
    expect(afterCommit).toHaveLength(1);
    expect(afterCommit[0]!.id).toBe('evt_real_42');
    expect(
      await store.getRecord('calendar', 'event', `${handle.tempID}:2026-12-24T10:00:00Z`),
    ).toBeUndefined();
    expect(
      (
        await store.getRecord<CalendarEvent>(
          'calendar',
          'event',
          'evt_real_42:2026-12-24T10:00:00Z',
        )
      )?.data.id,
    ).toBe('evt_real_42');

    // Second quick-create fails -> rolls back cleanly in QueryClient + IDB and shows error toast with Retry (M2)!
    const failDef = createDeferred<EventDocument>();
    const onRollback = vi.fn();
    const onRetry = vi.fn();
    const handle2 = executeOptimisticQuickCreate({
      queryClient,
      userID: USER_ID,
      draft: {
        summary: 'Broken event',
        calendar_id: 'cal_personal',
        day: '2026-12-24',
        start: 13 * 60,
        end: 14 * 60,
        allDay: false,
      },
      viewZone: TZ,
      createEvent: () => failDef.promise,
      onRollback,
      onRetry,
      onToast: (t) => toasts.push(t),
    });

    expect(queryClient.getQueryData<CalendarOccurrencesResult>(weekKey)!.items).toHaveLength(2);

    failDef.reject(new Error('calendar quota exceeded'));
    await handle2.promise;
    await flushCache();

    expect(onRollback).toHaveBeenCalledWith(handle2.tempID);
    expect(
      queryClient.getQueryData<CalendarOccurrencesResult>(weekKey)!.items.map((e) => e.id),
    ).toEqual(['evt_real_42']);
    expect(
      await store.getRecord('calendar', 'event', `${handle2.tempID}:2026-12-24T13:00:00Z`),
    ).toBeUndefined();
    const failedToast = toasts.find((t) => t.message === 'Could not create "Broken event"');
    expect(failedToast).toEqual(
      expect.objectContaining({
        message: 'Could not create "Broken event"',
        detail: 'calendar quota exceeded',
        tone: 'error',
        action: expect.objectContaining({ label: 'Retry' }),
      }),
    );
    failedToast!.action!.run();
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('rejects invalid resize where end is at or before start without mutating caches', () => {
    expect(() =>
      computeOptimisticGridTimes(
        makeEvent({ start: '2026-12-24T09:00:00Z', end: '2026-12-24T10:00:00Z' }),
        { kind: 'resize', end: '2026-12-24T09:00:00' },
        TZ,
      ),
    ).toThrow('The end must be after the start.');
  });

  it('handles cross-range solo event drag across cached occurrence slices and rolls back across both slices on failure', async () => {
    const ev = makeEvent({ start: '2026-12-24T09:00:00Z', end: '2026-12-24T10:00:00Z' });
    const week1Key = calendarOccurrencesQueryKey(USER_ID, '2026-12-20', '2026-12-27', TZ);
    const week2Key = calendarOccurrencesQueryKey(USER_ID, '2026-12-27', '2027-01-03', TZ);
    queryClient.setQueryData<CalendarOccurrencesResult>(week1Key, {
      items: [ev],
      incomplete: false,
    });
    queryClient.setQueryData<CalendarOccurrencesResult>(week2Key, { items: [], incomplete: false });

    const patchDef = createDeferred<EventDocument>();
    const run = executeOptimisticGridTimeChange({
      queryClient,
      userID: USER_ID,
      event: ev,
      timeChange: { kind: 'move', start: '2026-12-28T10:00:00', newDay: true },
      viewZone: TZ,
      getEvent: async () => makeDoc(),
      patchTiming: () => patchDef.promise,
      onToast: () => {},
    });

    // Immediately leaves week1 and appears in week2.
    expect(queryClient.getQueryData<CalendarOccurrencesResult>(week1Key)?.items).toEqual([]);
    expect(queryClient.getQueryData<CalendarOccurrencesResult>(week2Key)?.items[0]).toMatchObject({
      id: 'evt_1',
      start: '2026-12-28T10:00:00Z',
    });

    patchDef.reject(new Error('rejected'));
    await run;

    // Rolled back into week1 and removed from week2.
    expect(queryClient.getQueryData<CalendarOccurrencesResult>(week1Key)?.items[0]).toMatchObject({
      id: 'evt_1',
      start: '2026-12-24T09:00:00Z',
    });
    expect(queryClient.getQueryData<CalendarOccurrencesResult>(week2Key)?.items).toEqual([]);
  });

  it('keeps Calendar Delete permanently and Empty Trash strictly server-confirmed', async () => {
    const trashKey = ['calendar', USER_ID, 'trash'] as const;
    const trashedPage: InfiniteData<{
      items: Array<{ id: string; summary: string }>;
      next_cursor: null;
    }> = {
      pages: [{ items: [{ id: 'evt_trashed', summary: 'Old meeting' }], next_cursor: null }],
      pageParams: [undefined],
    };
    queryClient.setQueryData(trashKey, trashedPage);

    const toasts: ToastOptions[] = [];
    const delDef = createDeferred<{ data: undefined; error: undefined; response: Response }>();
    vi.spyOn(apiClient, 'DELETE').mockImplementationOnce(() => delDef.promise as never);

    const permObs = new MutationObserver(
      queryClient,
      createPermanentDeleteCalendarEventMutationOptions(queryClient, USER_ID, (t) =>
        toasts.push(t),
      ),
    );
    const permPromise = permObs.mutate('evt_trashed');

    // Still present in Trash cache while DELETE is in flight!
    expect(
      queryClient.getQueryData<typeof trashedPage>(trashKey)?.pages[0]?.items.map((i) => i.id),
    ).toEqual(['evt_trashed']);
    delDef.resolve({
      data: undefined,
      error: undefined,
      response: new Response(null, { status: 204 }),
    });
    await permPromise;
    expect(toasts.some((t) => t.message === 'Event permanently deleted')).toBe(true);

    const emptyDef = createDeferred<{
      data: { deleted_count: number };
      error: undefined;
      response: Response;
    }>();
    vi.spyOn(apiClient, 'POST').mockImplementationOnce(() => emptyDef.promise as never);
    const emptyObs = new MutationObserver(
      queryClient,
      createEmptyCalendarTrashMutationOptions(queryClient, USER_ID, (t) => toasts.push(t)),
    );
    const emptyPromise = emptyObs.mutate();

    // Still present in Trash cache while Empty Trash POST is in flight!
    expect(
      queryClient.getQueryData<typeof trashedPage>(trashKey)?.pages[0]?.items.map((i) => i.id),
    ).toEqual(['evt_trashed']);
    emptyDef.resolve({
      data: { deleted_count: 1 },
      error: undefined,
      response: new Response(null, { status: 200 }),
    });
    await emptyPromise;
    expect(toasts.some((t) => t.message === 'Calendar Trash emptied')).toBe(true);
  });

  it('restores the true pre-Drag-1 server baseline and invalidates when two overlapping drags both fail (H2, M1)', async () => {
    const ev = makeEvent({ start: '2026-12-24T09:00:00Z', end: '2026-12-24T10:00:00Z' });
    const weekKey = calendarOccurrencesQueryKey(USER_ID, '2026-12-20', '2026-12-27', TZ);
    queryClient.setQueryData<CalendarOccurrencesResult>(weekKey, {
      items: [ev],
      incomplete: false,
    });
    await store.putRecord({
      app: 'calendar',
      entityType: 'event',
      id: `${ev.id}:${ev.start}`,
      tier: 'core_metadata',
      data: ev,
    });
    await flushCache();

    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');
    const p1 = createDeferred<EventDocument>();
    const p2 = createDeferred<EventDocument>();
    const patchTiming = vi
      .fn()
      .mockImplementationOnce(() => p1.promise)
      .mockImplementationOnce(() => p2.promise);

    // Drag 1: 09:00 -> 11:00
    const r1 = executeOptimisticGridTimeChange({
      queryClient,
      userID: USER_ID,
      event: ev,
      timeChange: { kind: 'move', start: '2026-12-24T11:00:00' },
      viewZone: TZ,
      getEvent: async () => makeDoc(),
      patchTiming,
      onToast: () => {},
    });
    const afterDrag1 = queryClient.getQueryData<CalendarOccurrencesResult>(weekKey)!.items[0]!;
    expect(afterDrag1.start).toBe('2026-12-24T11:00:00Z');

    // Drag 2: 11:00 -> 15:00
    const r2 = executeOptimisticGridTimeChange({
      queryClient,
      userID: USER_ID,
      event: afterDrag1,
      timeChange: { kind: 'move', start: '2026-12-24T15:00:00' },
      viewZone: TZ,
      getEvent: async () => makeDoc(),
      patchTiming,
      onToast: () => {},
    });
    expect(queryClient.getQueryData<CalendarOccurrencesResult>(weekKey)!.items[0]!.start).toBe(
      '2026-12-24T15:00:00Z',
    );

    // Both drags fail!
    p1.reject(new Error('offline 1'));
    await r1;
    // Drag 1 was superseded so Drag 2's preview stays until Drag 2 resolves.
    expect(queryClient.getQueryData<CalendarOccurrencesResult>(weekKey)!.items[0]!.start).toBe(
      '2026-12-24T15:00:00Z',
    );

    p2.reject(new Error('offline 2'));
    await r2;
    await flushCache();

    // Must restore true server baseline 09:00–10:00 (NOT Drag 1's unsaved 11:00!) in QueryClient and IDB, and invalidate!
    expect(queryClient.getQueryData<CalendarOccurrencesResult>(weekKey)!.items[0]).toMatchObject({
      start: '2026-12-24T09:00:00Z',
      end: '2026-12-24T10:00:00Z',
    });
    expect(
      await store.getRecord('calendar', 'event', 'evt_1:2026-12-24T15:00:00Z'),
    ).toBeUndefined();
    expect(
      (await store.getRecord<CalendarEvent>('calendar', 'event', 'evt_1:2026-12-24T09:00:00Z'))
        ?.data.end,
    ).toBe('2026-12-24T10:00:00Z');
    expect(invalidateSpy).toHaveBeenCalled();
  });

  it('builds a following Resize from the true server start time when an earlier Move fails (H2)', async () => {
    const ev = makeEvent({ start: '2026-12-24T09:00:00Z', end: '2026-12-24T10:00:00Z' });
    const weekKey = calendarOccurrencesQueryKey(USER_ID, '2026-12-20', '2026-12-27', TZ);
    queryClient.setQueryData<CalendarOccurrencesResult>(weekKey, {
      items: [ev],
      incomplete: false,
    });

    const pMove = createDeferred<EventDocument>();
    const pResize = createDeferred<EventDocument>();
    const seenStarts: string[] = [];
    const patchTiming = vi
      .fn()
      .mockImplementationOnce((sel: CalendarEvent) => {
        seenStarts.push(sel.start);
        return pMove.promise;
      })
      .mockImplementationOnce((sel: CalendarEvent) => {
        seenStarts.push(sel.start);
        return pResize.promise;
      });

    // Move: 09:00 -> 11:00 (will fail)
    const rMove = executeOptimisticGridTimeChange({
      queryClient,
      userID: USER_ID,
      event: ev,
      timeChange: { kind: 'move', start: '2026-12-24T11:00:00' },
      viewZone: TZ,
      getEvent: async () => makeDoc(),
      patchTiming,
      onToast: () => {},
    });
    const afterMove = queryClient.getQueryData<CalendarOccurrencesResult>(weekKey)!.items[0]!;

    // Resize: end -> 13:00 (will succeed)
    const rResize = executeOptimisticGridTimeChange({
      queryClient,
      userID: USER_ID,
      event: afterMove,
      timeChange: { kind: 'resize', end: '2026-12-24T13:00:00' },
      viewZone: TZ,
      getEvent: async () => makeDoc(),
      patchTiming,
      onToast: () => {},
    });

    pMove.reject(new Error('move failed'));
    await rMove;

    // Wait for resize patch to run; it MUST receive the real server start 09:00, NOT the failed move's 11:00!
    await vi.waitFor(() =>
      expect(seenStarts).toEqual(['2026-12-24T09:00:00Z', '2026-12-24T09:00:00Z']),
    );

    pResize.resolve(
      makeDoc({
        start: '2026-12-24T09:00:00Z',
        end: '2026-12-24T13:00:00Z',
        wall_start: '2026-12-24T09:00:00',
        wall_end: '2026-12-24T13:00:00',
        etag: 'W/"2"',
      }),
    );
    await rResize;

    expect(queryClient.getQueryData<CalendarOccurrencesResult>(weekKey)!.items[0]).toMatchObject({
      start: '2026-12-24T09:00:00Z',
      end: '2026-12-24T13:00:00Z',
      etag: 'W/"2"',
    });
  });

  it('aborts and rolls back without calling PATCH if GET reveals external guests (L1)', async () => {
    const ev = makeEvent({ has_guests: undefined });
    const weekKey = calendarOccurrencesQueryKey(USER_ID, '2026-12-20', '2026-12-27', TZ);
    queryClient.setQueryData<CalendarOccurrencesResult>(weekKey, {
      items: [ev],
      incomplete: false,
    });

    const patchTiming = vi.fn();
    const toasts: ToastOptions[] = [];

    await executeOptimisticGridTimeChange({
      queryClient,
      userID: USER_ID,
      event: ev,
      timeChange: { kind: 'move', start: '2026-12-24T11:00:00' },
      viewZone: TZ,
      getEvent: async () => makeDoc({ has_guests: true, attendees: ['alice@example.com'] }),
      patchTiming,
      onToast: (t) => toasts.push(t),
    });

    // PATCH must NEVER be called for an attendee event!
    expect(patchTiming).not.toHaveBeenCalled();
    expect(queryClient.getQueryData<CalendarOccurrencesResult>(weekKey)!.items[0]?.start).toBe(
      '2026-12-24T09:00:00Z',
    );
    expect(toasts).toContainEqual(
      expect.objectContaining({
        tone: 'error',
      }),
    );
  });

  it('skips IndexedDB record writes on follower tabs while still updating QueryClient optimistically', async () => {
    bound.setRole('follower');
    const ev = makeEvent();
    const weekKey = calendarOccurrencesQueryKey(USER_ID, '2026-12-20', '2026-12-27', TZ);
    queryClient.setQueryData<CalendarOccurrencesResult>(weekKey, {
      items: [ev],
      incomplete: false,
    });
    await store.putRecord({
      app: 'calendar',
      entityType: 'event',
      id: `${ev.id}:${ev.start}`,
      tier: 'core_metadata',
      data: ev,
    });
    await flushCache();

    const patchDef = createDeferred<EventDocument>();
    const run = executeOptimisticGridTimeChange({
      queryClient,
      userID: USER_ID,
      event: ev,
      timeChange: { kind: 'move', start: '2026-12-24T11:30:00' },
      viewZone: TZ,
      getEvent: async () => makeDoc(),
      patchTiming: () => patchDef.promise,
      onToast: () => {},
    });

    expect(queryClient.getQueryData<CalendarOccurrencesResult>(weekKey)?.items[0]?.start).toBe(
      '2026-12-24T11:30:00Z',
    );
    await flushCache();
    // Follower tab must NOT write or delete IDB records.
    expect(await store.getRecord('calendar', 'event', 'evt_1:2026-12-24T09:00:00Z')).toBeDefined();
    expect(
      await store.getRecord('calendar', 'event', 'evt_1:2026-12-24T11:30:00Z'),
    ).toBeUndefined();

    patchDef.resolve(
      makeDoc({
        start: '2026-12-24T11:30:00Z',
        end: '2026-12-24T12:30:00Z',
        wall_start: '2026-12-24T11:30:00',
        wall_end: '2026-12-24T12:30:00',
        etag: 'W/"2"',
      }),
    );
    await run;
    await flushCache();
    expect(
      await store.getRecord('calendar', 'event', 'evt_1:2026-12-24T11:30:00Z'),
    ).toBeUndefined();
  });

  it('rolls back silently without an error toast and invokes onDiscoveredGuests when GET reveals external guests', async () => {
    const ev = makeEvent({ has_guests: undefined });
    const weekKey = calendarOccurrencesQueryKey(USER_ID, '2026-12-20', '2026-12-27', TZ);
    queryClient.setQueryData<CalendarOccurrencesResult>(weekKey, {
      items: [ev],
      incomplete: false,
    });
    await store.putRecord({
      app: 'calendar',
      entityType: 'event',
      id: `${ev.id}:${ev.start}`,
      tier: 'core_metadata',
      data: ev,
    });
    await flushCache();

    const discoveredDoc = makeDoc({
      has_guests: true,
      attendees: ['alice@example.com'],
      organizer: 'me@example.com',
    });
    const timeChange = { kind: 'move' as const, start: '2026-12-24T11:00:00' };
    const patchTiming = vi.fn();
    const toasts: ToastOptions[] = [];
    const onDiscoveredGuests = vi.fn();

    const ok = await executeOptimisticGridTimeChange({
      queryClient,
      userID: USER_ID,
      event: ev,
      timeChange,
      viewZone: TZ,
      getEvent: async () => discoveredDoc,
      patchTiming,
      onToast: (t) => toasts.push(t),
      onDiscoveredGuests,
    });
    await flushCache();

    expect(ok).toBe(false);
    expect(patchTiming).not.toHaveBeenCalled();
    expect(toasts).toEqual([]);
    expect(onDiscoveredGuests).toHaveBeenCalledTimes(1);
    expect(onDiscoveredGuests).toHaveBeenCalledWith(ev, discoveredDoc, timeChange);
    // Occurrence cache and IndexedDB rolled back cleanly to original time.
    expect(queryClient.getQueryData<CalendarOccurrencesResult>(weekKey)!.items[0]).toMatchObject({
      start: '2026-12-24T09:00:00Z',
      end: '2026-12-24T10:00:00Z',
    });
    expect(
      await store.getRecord('calendar', 'event', 'evt_1:2026-12-24T11:00:00Z'),
    ).toBeUndefined();
    expect(
      (await store.getRecord<CalendarEvent>('calendar', 'event', 'evt_1:2026-12-24T09:00:00Z'))
        ?.data.end,
    ).toBe('2026-12-24T10:00:00Z');
    // Fresh snapshot is cached for the session's pre-flight flow.
    expect(queryClient.getQueryData<EventDocument>(['calendar', USER_ID, 'event', ev.id])).toEqual(
      discoveredDoc,
    );
  });

  it('rolls back a single resize silently without an error toast and invokes onDiscoveredGuests', async () => {
    const ev = makeEvent({ has_guests: undefined });
    const weekKey = calendarOccurrencesQueryKey(USER_ID, '2026-12-20', '2026-12-27', TZ);
    queryClient.setQueryData<CalendarOccurrencesResult>(weekKey, {
      items: [ev],
      incomplete: false,
    });

    const discoveredDoc = makeDoc({
      has_guests: true,
      attendees: ['bob@example.com'],
    });
    const resizeChange = { kind: 'resize' as const, end: '2026-12-24T12:30:00' };
    const patchTiming = vi.fn();
    const toasts: ToastOptions[] = [];
    const onDiscoveredGuests = vi.fn();

    const ok = await executeOptimisticGridTimeChange({
      queryClient,
      userID: USER_ID,
      event: ev,
      timeChange: resizeChange,
      viewZone: TZ,
      getEvent: async () => discoveredDoc,
      patchTiming,
      onToast: (t) => toasts.push(t),
      onDiscoveredGuests,
    });

    expect(ok).toBe(false);
    expect(patchTiming).not.toHaveBeenCalled();
    expect(toasts).toEqual([]);
    expect(onDiscoveredGuests).toHaveBeenCalledTimes(1);
    expect(onDiscoveredGuests).toHaveBeenCalledWith(ev, discoveredDoc, resizeChange);
    expect(queryClient.getQueryData<CalendarOccurrencesResult>(weekKey)!.items[0]).toMatchObject({
      start: '2026-12-24T09:00:00Z',
      end: '2026-12-24T10:00:00Z',
    });
  });

  it('rolls back overlapping move+resize without inventing an unseen range when GET reveals guests', async () => {
    const ev = makeEvent({ has_guests: undefined });
    const weekKey = calendarOccurrencesQueryKey(USER_ID, '2026-12-20', '2026-12-27', TZ);
    queryClient.setQueryData<CalendarOccurrencesResult>(weekKey, {
      items: [ev],
      incomplete: false,
    });

    const get1 = createDeferred<EventDocument>();
    const get2 = createDeferred<EventDocument>();
    const getEvent = vi
      .fn()
      .mockImplementationOnce(() => get1.promise)
      .mockImplementationOnce(() => get2.promise);
    const patchTiming = vi.fn();
    const toasts: ToastOptions[] = [];
    const onDiscoveredGuests = vi.fn();
    const discoveredDoc = makeDoc({
      has_guests: true,
      attendees: ['bob@example.com'],
    });
    const moveChange = { kind: 'move' as const, start: '2026-12-24T11:00:00' };
    const resizeChange = { kind: 'resize' as const, end: '2026-12-24T12:30:00' };

    const r1 = executeOptimisticGridTimeChange({
      queryClient,
      userID: USER_ID,
      event: ev,
      timeChange: moveChange,
      viewZone: TZ,
      getEvent,
      patchTiming,
      onToast: (t) => toasts.push(t),
      onDiscoveredGuests,
    });
    const afterDrag1 = queryClient.getQueryData<CalendarOccurrencesResult>(weekKey)!.items[0]!;
    const r2 = executeOptimisticGridTimeChange({
      queryClient,
      userID: USER_ID,
      event: afterDrag1,
      timeChange: resizeChange,
      viewZone: TZ,
      getEvent,
      patchTiming,
      onToast: (t) => toasts.push(t),
      onDiscoveredGuests,
    });

    get1.resolve(discoveredDoc);
    await r1;
    // Superseded first drag must not fire onDiscoveredGuests or show a toast.
    expect(onDiscoveredGuests).not.toHaveBeenCalled();
    expect(toasts).toEqual([]);

    get2.resolve(discoveredDoc);
    await r2;

    // Must NOT hand off a mismatched 09:00-12:30 resize after an overlapping move;
    // rolls back to original 09:00-10:00, caches discoveredDoc, and asks User to drag again.
    expect(patchTiming).not.toHaveBeenCalled();
    expect(onDiscoveredGuests).not.toHaveBeenCalled();
    expect(toasts).toEqual([
      {
        message: 'Could not resize event',
        detail: 'This event has attendees. Try dragging it again.',
        tone: 'error',
      },
    ]);
    expect(queryClient.getQueryData<CalendarOccurrencesResult>(weekKey)!.items[0]).toMatchObject({
      start: '2026-12-24T09:00:00Z',
      end: '2026-12-24T10:00:00Z',
    });
    expect(queryClient.getQueryData<EventDocument>(['calendar', USER_ID, 'event', ev.id])).toEqual(
      discoveredDoc,
    );
  });
});
