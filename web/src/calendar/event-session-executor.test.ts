// @vitest-environment node
import { QueryClient } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { apiClient } from '../api/client';
import { APIError } from '../api/result';
import type { ToastOptions } from '../components/ui/toast';
import {
  createCalendarEventSessionStore,
  createCalendarDraftSlot,
  type CalendarEvent,
  type CalendarEventDocument,
  type CalendarMutationSettlement,
  type CalendarResource,
  type CalendarSessionIntent,
  type CalendarSessionReadContext,
  type ScheduledEventDelete,
} from './event-session';
import {
  createCalendarEventSessionExecutor,
  type CalendarEventSessionExecutorDeps,
  type CalendarEventSessionEffects,
} from './event-session-executor';
import type { OptimisticQuickCreateHandle } from './optimistic';
import {
  areSessionReadContextsEqual,
  createEventDetailsQueryOptions,
  createSeriesDetailsQueryOptions,
  getActiveSessionEventTarget,
  isEventDetailsQueryEnabled,
  normalizeDetailsRead,
  normalizeInvitationSenders,
} from './use-event-session';

const USER_ID = 'usr_exec_1';
const TZ = 'UTC';

function makeCalendar(overrides: Partial<CalendarResource> = {}): CalendarResource {
  return {
    id: 'cal_local',
    name: 'Personal',
    slug: 'personal',
    order: 0,
    color: '#3b82f6',
    hidden: false,
    read_only: false,
    dav_exposed: false,
    etag: 'W/"cal-1"',
    ...overrides,
  };
}

function makeEvent(overrides: Partial<CalendarEvent> = {}): CalendarEvent {
  return {
    id: 'evt_1',
    calendar_id: 'cal_local',
    summary: 'Design review',
    start: '2026-12-24T09:00:00Z',
    end: '2026-12-24T10:00:00Z',
    editable_start: true,
    recurring: false,
    has_guests: true,
    etag: 'W/"1"',
    ...overrides,
  };
}

function makeDoc(overrides: Partial<CalendarEventDocument> = {}): CalendarEventDocument {
  return {
    id: 'evt_1',
    calendar_id: 'cal_local',
    summary: 'Design review',
    start: '2026-12-24T09:00:00Z',
    end: '2026-12-24T10:00:00Z',
    wall_start: '2026-12-24T09:00:00',
    wall_end: '2026-12-24T10:00:00',
    timezone: 'UTC',
    end_timezone: 'UTC',
    editable_start: true,
    recurring: false,
    has_guests: true,
    organizer: 'me@example.com',
    attendees: ['alice@example.com'],
    attendee_statuses: [
      { email: 'me@example.com', status: 'accepted', is_self: true },
      { email: 'alice@example.com', status: 'needs_action', is_self: false },
    ],
    alarm_offsets: [],
    other_alarms: 0,
    availability: 'busy',
    can_counter: false,
    icalendar: '',
    etag: 'W/"1"',
    ...overrides,
  };
}

function makeContext(
  overrides: Partial<CalendarSessionReadContext> = {},
): CalendarSessionReadContext {
  return {
    date: '2026-12-24',
    today: '2026-12-24',
    visibleDays: ['2026-12-21', '2026-12-22', '2026-12-23', '2026-12-24', '2026-12-25'],
    timezone: TZ,
    calendars: [makeCalendar()],
    defaultCalendarID: 'cal_local',
    preferencesSettled: true,
    ownEmails: ['me@example.com'],
    senders: [
      {
        id: 'id_primary',
        account_id: 'acc_1',
        email: 'me@example.com',
        is_primary: true,
      },
    ],
    sendersFailed: false,
    ...overrides,
  };
}

function makeFakeDeps() {
  const toasts: ToastOptions[] = [];
  const createEvent = vi.fn<CalendarEventSessionExecutorDeps['createEvent']>(async () =>
    makeDoc({ id: 'evt_created', etag: 'W/"1"' }),
  );
  const patchEvent = vi.fn<CalendarEventSessionExecutorDeps['patchEvent']>(async () =>
    makeDoc({ etag: 'W/"2"' }),
  );
  const duplicateEvent = vi.fn<CalendarEventSessionExecutorDeps['duplicateEvent']>(async () =>
    makeDoc({ id: 'evt_copy', etag: 'W/"1"' }),
  );
  const respondToInvitation = vi.fn<CalendarEventSessionExecutorDeps['respondToInvitation']>(
    async () => ({ event: makeDoc({ etag: 'W/"2"', participation: 'accepted' }) }),
  );
  const proposeNewTime = vi.fn<CalendarEventSessionExecutorDeps['proposeNewTime']>(async () =>
    makeDoc({ etag: 'W/"2"' }),
  );
  const commitGridTimeChange = vi.fn<CalendarEventSessionExecutorDeps['commitGridTimeChange']>(
    async () => makeDoc({ etag: 'W/"2"' }),
  );
  const sendDeleteImmediate = vi.fn<CalendarEventSessionExecutorDeps['sendDeleteImmediate']>(
    async (_item, settled) => {
      await settled();
      return 'trash_1';
    },
  );
  const holdDeleteWithUndo = vi.fn<CalendarEventSessionExecutorDeps['holdDeleteWithUndo']>();
  const restoreTrashedEvent = vi.fn<CalendarEventSessionExecutorDeps['restoreTrashedEvent']>(
    async () => undefined,
  );
  const dismissRestoreToasts = vi.fn<CalendarEventSessionExecutorDeps['dismissRestoreToasts']>();
  const runOptimisticQuickCreate = vi.fn<
    CalendarEventSessionExecutorDeps['runOptimisticQuickCreate']
  >((params): OptimisticQuickCreateHandle => {
    const tempID = `optimistic-event-${params.idempotencyKey ?? 'auto'}`;
    return {
      tempID,
      optimisticEvent: makeEvent({ id: tempID, summary: params.draft.summary }),
      promise: Promise.resolve(makeDoc({ id: 'evt_qc_1', summary: params.draft.summary })),
    };
  });
  let keyCounter = 0;
  const newKey = vi.fn(() => `key-${++keyCounter}`);
  const showToast = vi.fn((options: ToastOptions) => {
    toasts.push(options);
    return `toast-${toasts.length}`;
  });

  const deps = {
    createEvent,
    patchEvent,
    duplicateEvent,
    respondToInvitation,
    proposeNewTime,
    commitGridTimeChange,
    sendDeleteImmediate,
    holdDeleteWithUndo,
    restoreTrashedEvent,
    dismissRestoreToasts,
    runOptimisticQuickCreate,
    newKey,
    showToast,
  } satisfies CalendarEventSessionExecutorDeps;

  return { deps, toasts };
}

describe('createCalendarEventSessionExecutor (node environment)', () => {
  let queryClient: QueryClient;

  beforeEach(() => {
    queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
  });

  afterEach(() => {
    queryClient.clear();
    vi.restoreAllMocks();
  });

  it('executes createEvent, patchEvent, duplicateEvent, and proposeNewTime with opID settlements and cache invalidations', async () => {
    const { deps } = makeFakeDeps();
    const settlements: CalendarMutationSettlement[] = [];
    const followUps: CalendarSessionIntent[] = [];
    const effects: CalendarEventSessionEffects = {
      clearEventSearchParam: vi.fn(),
      navigateToDate: vi.fn(),
      restoreCalendarFocus: vi.fn(),
      onSaved: vi.fn(),
      onResponded: vi.fn(),
    };
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');

    const executor = createCalendarEventSessionExecutor({
      queryClient,
      userID: USER_ID,
      getTimezone: () => TZ,
      effects,
      deps,
      onSettlement: (settlement) => {
        settlements.push(settlement);
        return followUps.splice(0, followUps.length);
      },
    });

    // 1. createEvent with invitations + follow-up intents
    followUps.push(
      { kind: 'navigateToDate', date: '2026-12-30' },
      { kind: 'restoreCalendarFocus' },
    );
    await executor.executeIntents([
      {
        kind: 'createEvent',
        opID: 10,
        body: {
          summary: 'Launch',
          calendar_id: 'cal_local',
          start: '2026-12-30T10:00:00',
          end: '2026-12-30T11:00:00',
          timezone: TZ,
        },
        idempotencyKey: 'idem-create-1',
        invitations: { from: 'id_primary', to: ['alice@example.com'] },
      },
    ]);

    expect(deps.createEvent).toHaveBeenCalledWith(
      expect.objectContaining({ summary: 'Launch' }),
      'idem-create-1',
      { from: 'id_primary', to: ['alice@example.com'] },
    );
    expect(settlements[0]).toEqual({
      opID: 10,
      ok: true,
      event: expect.objectContaining({ id: 'evt_created' }),
    });
    expect(effects.onSaved).toHaveBeenCalledWith(expect.objectContaining({ id: 'evt_created' }));
    expect(effects.navigateToDate).toHaveBeenCalledWith('2026-12-30');
    expect(effects.restoreCalendarFocus).toHaveBeenCalledTimes(1);
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['calendar', USER_ID] });

    // 2. patchEvent with scope + recurrenceID + invitations
    await executor.executeIntents([
      {
        kind: 'patchEvent',
        opID: 11,
        eventID: 'evt_1',
        etag: 'W/"1"',
        body: { summary: 'Updated' },
        scope: 'occurrence',
        recurrenceID: '2026-12-24T09:00:00Z',
        invitations: { from: 'id_primary', to: ['alice@example.com'] },
      },
    ]);

    expect(deps.patchEvent).toHaveBeenCalledWith(
      { id: 'evt_1', etag: 'W/"1"' },
      { summary: 'Updated' },
      {
        scope: 'occurrence',
        recurrence_id: '2026-12-24T09:00:00Z',
        send_invitations_from: 'id_primary',
        send_invitations_to: ['alice@example.com'],
      },
    );
    expect(settlements[1]).toEqual({
      opID: 11,
      ok: true,
      event: expect.objectContaining({ etag: 'W/"2"' }),
    });

    // 3. patchEvent with explicit empty `to: []` strips invitation query params so server never emails everyone
    await executor.executeIntents([
      {
        kind: 'patchEvent',
        opID: 12,
        eventID: 'evt_1',
        etag: 'W/"2"',
        body: { summary: 'Quiet' },
        invitations: { from: 'id_primary', to: [] },
      },
    ]);
    expect(deps.patchEvent).toHaveBeenLastCalledWith(
      { id: 'evt_1', etag: 'W/"2"' },
      { summary: 'Quiet' },
      undefined,
    );

    // 4. duplicateEvent
    await executor.executeIntents([
      {
        kind: 'duplicateEvent',
        opID: 13,
        eventID: 'evt_1',
        etag: 'W/"2"',
        calendarID: 'cal_work',
        idempotencyKey: 'idem-dup-1',
      },
    ]);
    expect(deps.duplicateEvent).toHaveBeenCalledWith('evt_1', 'W/"2"', 'cal_work', 'idem-dup-1');
    expect(settlements[3]).toEqual({
      opID: 13,
      ok: true,
      event: expect.objectContaining({ id: 'evt_copy' }),
    });

    // 5. proposeNewTime invalidates both Calendar and Mail invitation caches
    invalidateSpy.mockClear();
    await executor.executeIntents([
      {
        kind: 'proposeNewTime',
        opID: 14,
        eventID: 'evt_1',
        etag: 'W/"2"',
        body: {
          start: '2026-12-24T13:00:00',
          end: '2026-12-24T14:00:00',
          all_day: false,
          timezone: TZ,
          status: 'tentative',
          comment: 'Afternoon works better',
        },
      },
    ]);
    expect(deps.proposeNewTime).toHaveBeenCalledWith('evt_1', 'W/"2"', {
      start: '2026-12-24T13:00:00',
      end: '2026-12-24T14:00:00',
      all_day: false,
      timezone: TZ,
      status: 'tentative',
      comment: 'Afternoon works better',
    });
    expect(deps.dismissRestoreToasts).toHaveBeenCalledWith('evt_1', undefined);
    expect(effects.onResponded).toHaveBeenCalledWith(expect.objectContaining({ etag: 'W/"2"' }));
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['calendar', USER_ID] });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['mail', USER_ID, 'invitation'] });
    expect(settlements[4]).toEqual({
      opID: 14,
      ok: true,
      event: expect.objectContaining({ etag: 'W/"2"' }),
    });
  });

  it('handles respondToInvitation for Accept/Maybe vs Declined (Trash + Undo) and declineOnDelete', async () => {
    const { deps, toasts } = makeFakeDeps();
    const settlements: CalendarMutationSettlement[] = [];
    const effects: CalendarEventSessionEffects = {
      onResponded: vi.fn(),
      onEventRemoved: vi.fn(),
    };
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');
    const removeSpy = vi.spyOn(queryClient, 'removeQueries');

    const executor = createCalendarEventSessionExecutor({
      queryClient,
      userID: USER_ID,
      getTimezone: () => TZ,
      effects,
      deps,
      onSettlement: (s) => {
        settlements.push(s);
        return [];
      },
    });

    // Accept keeps details open, no Trash toast.
    await executor.executeIntents([
      {
        kind: 'respondToInvitation',
        opID: 20,
        eventID: 'evt_rsvp',
        etag: 'W/"1"',
        title: 'Team Sync',
        status: 'accepted',
        body: { status: 'accepted' },
        idempotencyKey: 'idem-rsvp-accept',
      },
    ]);
    expect(toasts).toEqual([]);
    expect(effects.onResponded).toHaveBeenCalledTimes(1);
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['mail', USER_ID, 'invitation'] });
    expect(settlements[0]).toMatchObject({ opID: 20, ok: true });

    // Declined moves to Trash and offers Undo restoring the X-Outpost-Trash-Id header value.
    deps.respondToInvitation.mockResolvedValueOnce({
      event: makeDoc({ id: 'evt_rsvp', participation: 'declined' }),
      trashID: 'trash_occ_99',
    });
    await executor.executeIntents([
      {
        kind: 'respondToInvitation',
        opID: 21,
        eventID: 'evt_rsvp',
        etag: 'W/"2"',
        title: 'Team Sync',
        status: 'declined',
        scope: 'occurrence',
        recurrenceID: '2026-12-24T09:00:00Z',
        body: {
          status: 'declined',
          scope: 'occurrence',
          recurrence_id: '2026-12-24T09:00:00Z',
          notify: true,
        },
        idempotencyKey: 'idem-rsvp-decline',
      },
    ]);
    expect(removeSpy).toHaveBeenCalledWith({
      queryKey: ['calendar', USER_ID, 'event', 'evt_rsvp'],
      type: 'inactive',
    });
    expect(effects.onEventRemoved).toHaveBeenCalledWith('evt_rsvp');
    expect(toasts).toHaveLength(1);
    expect(toasts[0]!.action?.label).toBe('Undo');
    await toasts[0]!.action!.run();
    expect(deps.restoreTrashedEvent).toHaveBeenCalledWith('trash_occ_99', true);
    expect(settlements[1]).toMatchObject({ opID: 21, ok: true });

    // declineOnDelete with following tasks deleted shows linked-tasks detail notice and Undo.
    deps.sendDeleteImmediate.mockImplementationOnce(async (_item, settled) => {
      await settled();
      return 'trash_del_7';
    });
    const deleteItem: ScheduledEventDelete = {
      id: 'evt_del',
      etag: 'W/"3"',
      title: 'Quarterly Review',
      scope: 'series',
      followingTasksAction: 'delete',
      decline: { notify: true, comment: 'Out of office' },
      idempotencyKey: 'idem-del-decline',
    };
    await executor.executeIntents([{ kind: 'declineOnDelete', opID: 22, item: deleteItem }]);
    expect(deps.sendDeleteImmediate).toHaveBeenCalledWith(deleteItem, expect.any(Function));
    expect(toasts).toHaveLength(2);
    expect(toasts[1]).toMatchObject({
      detail: 'Linked tasks stay in Tasks Trash; Undo restores only the event.',
      action: expect.objectContaining({ label: 'Undo' }),
    });
    await toasts[1]!.action!.run();
    expect(deps.restoreTrashedEvent).toHaveBeenCalledWith('trash_del_7', true);
    expect(settlements[2]).toEqual({ opID: 22, ok: true });
  });

  it('handles 412 conflict settlements and refetchEvent intents cleanly', async () => {
    const { deps } = makeFakeDeps();
    const settlements: CalendarMutationSettlement[] = [];
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');

    deps.patchEvent.mockRejectedValueOnce(
      new APIError(412, 'precondition_failed', 'This event changed in another tab.'),
    );

    const executor = createCalendarEventSessionExecutor({
      queryClient,
      userID: USER_ID,
      getTimezone: () => TZ,
      deps,
      onSettlement: (settlement) => {
        settlements.push(settlement);
        if (!settlement.ok && settlement.status === 412) {
          return [
            {
              kind: 'refetchEvent',
              eventID: 'evt_1',
              recurrenceID: '2026-12-24T09:00:00Z',
            },
          ];
        }
        return [];
      },
    });

    await executor.executeIntents([
      {
        kind: 'patchEvent',
        opID: 30,
        eventID: 'evt_1',
        etag: 'W/"stale"',
        body: { summary: 'Conflict' },
      },
    ]);

    expect(settlements).toEqual([
      {
        opID: 30,
        ok: false,
        status: 412,
        code: 'precondition_failed',
        message: 'This event changed in another tab.',
      },
    ]);
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: ['calendar', USER_ID, 'event', 'evt_1', '2026-12-24T09:00:00Z'],
    });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['calendar', USER_ID] });
  });

  it('presents the full grid-drag toast matrix and executes quiet non-emailing Undo on revertGridTimeChange', async () => {
    const { deps, toasts } = makeFakeDeps();
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');

    const executor = createCalendarEventSessionExecutor({
      queryClient,
      userID: USER_ID,
      getTimezone: () => TZ,
      deps,
      onSettlement: () => [],
    });

    // 1. Quiet non-recurring move with Undo -> clicking Undo patches quietly with ZERO invitations!
    await executor.executeIntents([
      {
        kind: 'showToast',
        message: 'Event moved',
        undo: {
          kind: 'revertGridTimeChange',
          action: 'move',
          eventID: 'evt_1',
          etag: 'W/"2"',
          body: { start: '2026-12-24T09:00:00', end: '2026-12-24T10:00:00' },
        },
      },
    ]);

    expect(toasts[0]).toMatchObject({
      message: 'Event moved',
      tone: 'neutral',
      action: expect.objectContaining({ label: 'Undo' }),
    });
    // Double invocation must be ignored once in-flight/run.
    await Promise.all([toasts[0]!.action!.run(), toasts[0]!.action!.run()]);
    expect(deps.patchEvent).toHaveBeenCalledTimes(1);
    expect(deps.patchEvent).toHaveBeenCalledWith(
      { id: 'evt_1', etag: 'W/"2"' },
      { start: '2026-12-24T09:00:00', end: '2026-12-24T10:00:00' },
      undefined,
    );
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['calendar', USER_ID] });

    // 2. Emailed move & resize -> non-undo confirmation toasts.
    await executor.executeIntents([
      { kind: 'showToast', message: 'Event moved · Update sent' },
      { kind: 'showToast', message: 'Event resized · Update sent' },
    ]);
    expect(toasts[1]).toEqual({ message: 'Event moved · Update sent', tone: 'neutral' });
    expect(toasts[1]!.action).toBeUndefined();
    expect(toasts[2]).toEqual({ message: 'Event resized · Update sent', tone: 'neutral' });
    expect(toasts[2]!.action).toBeUndefined();

    // 3. No usable sender -> "Attendees weren't emailed." detail (Undo on non-recurring, non-undo on recurring).
    await executor.executeIntents([
      {
        kind: 'showToast',
        message: 'Event resized',
        detail: "Attendees weren't emailed.",
        undo: {
          kind: 'revertGridTimeChange',
          action: 'resize',
          eventID: 'evt_1',
          etag: 'W/"3"',
          body: { end: '2026-12-24T10:00:00' },
        },
      },
      {
        kind: 'showToast',
        message: 'Event moved',
        detail: "Attendees weren't emailed.",
      },
    ]);
    expect(toasts[3]).toMatchObject({
      message: 'Event resized',
      detail: "Attendees weren't emailed.",
      action: expect.objectContaining({ label: 'Undo' }),
    });
    expect(toasts[4]).toEqual({
      message: 'Event moved',
      detail: "Attendees weren't emailed.",
      tone: 'neutral',
    });
    expect(toasts[4]!.action).toBeUndefined();

    // 4. Undo failure surfaces an error toast ("Could not undo resize") and invalidates on 412.
    deps.patchEvent.mockRejectedValueOnce(new APIError(412, 'precondition_failed', 'Stale etag'));
    invalidateSpy.mockClear();
    await toasts[3]!.action!.run();
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['calendar', USER_ID] });
    expect(toasts[5]).toEqual({
      message: 'Could not undo resize',
      detail: 'Stale etag',
      tone: 'error',
    });

    // 5. Plain non-undo recurring toast & pre-flight error toast.
    await executor.executeIntents([
      { kind: 'showToast', message: 'Event moved' },
      {
        kind: 'showToast',
        message: 'This event changed. Try again with its latest time.',
        tone: 'error',
      },
    ]);
    expect(toasts[6]).toEqual({ message: 'Event moved', tone: 'neutral' });
    expect(toasts[7]).toEqual({
      message: 'This event changed. Try again with its latest time.',
      tone: 'error',
    });
  });

  it('executes fire-and-close handoffs (optimisticQuickCreate and scheduleDelete) and external effects', async () => {
    const { deps, toasts } = makeFakeDeps();
    const effects: CalendarEventSessionEffects = {
      clearEventSearchParam: vi.fn(),
      navigateToDate: vi.fn(),
      restoreCalendarFocus: vi.fn(),
      onEventRemoved: vi.fn(),
      onQuickCreateStarted: vi.fn(),
      onQuickCreateCreated: vi.fn(),
      onQuickCreateRollback: vi.fn(),
    };

    const executor = createCalendarEventSessionExecutor({
      queryClient,
      userID: USER_ID,
      getTimezone: () => TZ,
      effects,
      deps,
      onSettlement: () => [],
    });

    // 1. optimisticQuickCreate + retry
    await executor.executeIntents([
      {
        kind: 'optimisticQuickCreate',
        draft: {
          summary: 'Coffee',
          calendar_id: 'cal_local',
          day: '2026-12-24',
          start: 600,
          end: 660,
          allDay: false,
        },
        timezone: 'America/Los_Angeles',
      },
    ]);
    expect(deps.runOptimisticQuickCreate).toHaveBeenCalledTimes(1);
    const qcParams = deps.runOptimisticQuickCreate.mock.calls[0]![0];
    expect(qcParams.viewZone).toBe('America/Los_Angeles');
    expect(effects.onQuickCreateStarted).toHaveBeenCalledWith('optimistic-event-auto');
    qcParams.onRetry?.();
    expect(deps.runOptimisticQuickCreate).toHaveBeenCalledTimes(2);
    expect(deps.runOptimisticQuickCreate.mock.calls[1]![0].idempotencyKey).toBe('key-1');

    // 2. scheduleDelete with cancellation emails uses held deleteWithUndo
    const cancelDelete: ScheduledEventDelete = {
      id: 'evt_sent',
      etag: 'W/"1"',
      title: 'Client sync',
      sendFrom: 'id_primary',
      sendTo: ['alice@example.com'],
    };
    await executor.executeIntents([{ kind: 'scheduleDelete', item: cancelDelete }]);
    expect(deps.dismissRestoreToasts).toHaveBeenCalledWith('evt_sent', undefined);
    expect(effects.onEventRemoved).toHaveBeenCalledWith('evt_sent');
    expect(deps.holdDeleteWithUndo).toHaveBeenCalledWith(cancelDelete, expect.any(Function));
    expect(deps.sendDeleteImmediate).not.toHaveBeenCalled();

    // 3. scheduleDelete without cancellation emails runs immediate delete + Trash Undo toast
    const soloDelete: ScheduledEventDelete = {
      id: 'evt_solo',
      etag: 'W/"1"',
      title: 'Focus',
    };
    deps.sendDeleteImmediate.mockImplementationOnce(async (_item, settled) => {
      await settled();
      return 'trash_solo_1';
    });
    await executor.executeIntents([{ kind: 'scheduleDelete', item: soloDelete }]);
    expect(deps.sendDeleteImmediate).toHaveBeenCalledWith(soloDelete, expect.any(Function));
    expect(toasts).toHaveLength(1);
    expect(toasts[0]!.action?.label).toBe('Undo');
    await toasts[0]!.action!.run();
    expect(deps.restoreTrashedEvent).toHaveBeenCalledWith('trash_solo_1', true);

    // 4. scheduleDelete partial scope without trash ID shows non-trashable fallback notice
    const partialDelete: ScheduledEventDelete = {
      id: 'evt_rec',
      etag: 'W/"1"',
      title: 'Standup',
      scope: 'occurrence',
      recurrenceID: '2026-12-24T09:00:00Z',
    };
    deps.sendDeleteImmediate.mockImplementationOnce(async (_item, settled) => {
      await settled();
      return undefined;
    });
    await executor.executeIntents([{ kind: 'scheduleDelete', item: partialDelete }]);
    expect(toasts[1]).toEqual({
      message: 'Event deleted',
      detail: 'This recurrence rule could not be saved to Trash.',
    });

    // 5. External effects
    await executor.executeIntents([
      { kind: 'clearEventSearchParam' },
      { kind: 'navigateToDate', date: '2026-12-31' },
      { kind: 'restoreCalendarFocus' },
    ]);
    expect(effects.clearEventSearchParam).toHaveBeenCalledTimes(1);
    expect(effects.navigateToDate).toHaveBeenCalledWith('2026-12-31');
    expect(effects.restoreCalendarFocus).toHaveBeenCalledTimes(1);
  });

  it('integrates end-to-end with the vanilla Event Session store for local Sent Invitation drags and mid-flight unmount settlement', async () => {
    const slot = createCalendarDraftSlot();
    const store = createCalendarEventSessionStore(USER_ID, makeContext(), { draftSlot: slot });
    const { deps, toasts } = makeFakeDeps();
    let mounted = true;
    const effects: CalendarEventSessionEffects = {
      clearEventSearchParam: vi.fn(),
      navigateToDate: vi.fn(),
      restoreCalendarFocus: vi.fn(),
    };

    const executor = createCalendarEventSessionExecutor({
      queryClient,
      userID: USER_ID,
      getTimezone: () => TZ,
      deps,
      effects: {
        clearEventSearchParam: () => {
          if (mounted) effects.clearEventSearchParam?.();
        },
        navigateToDate: (d) => {
          if (mounted) effects.navigateToDate?.(d);
        },
        restoreCalendarFocus: () => {
          if (mounted) effects.restoreCalendarFocus?.();
        },
      },
      onSettlement: (settlement) =>
        store.getState().dispatch({ type: 'settleMutation', settlement }),
    });

    const dispatchAndRun = (cmd: Parameters<ReturnType<typeof store.getState>['dispatch']>[0]) =>
      executor.executeIntents(store.getState().dispatch(cmd));

    // A. Non-recurring local Sent Invitation drag -> Send -> "Event moved · Update sent" (non-undo).
    const ev = makeEvent();
    const doc = makeDoc();
    deps.commitGridTimeChange.mockResolvedValueOnce(makeDoc({ etag: 'W/"2"' }));
    await dispatchAndRun({
      type: 'openGridTimeChange',
      event: ev,
      timeChange: { kind: 'move', start: '2026-12-24T11:00:00' },
      snapshot: doc,
      detailsStatus: 'ready',
    });
    expect(store.getState().session.active.kind).toBe('invite');

    await dispatchAndRun({ type: 'confirmInvite', send: true });
    expect(deps.commitGridTimeChange).toHaveBeenCalledWith(
      ev,
      doc,
      { kind: 'move', start: '2026-12-24T11:00:00' },
      TZ,
      undefined,
      { from: 'id_primary', to: ['alice@example.com'] },
    );
    expect(store.getState().session.active.kind).toBe('idle');
    expect(toasts[0]).toEqual({ message: 'Event moved · Update sent', tone: 'neutral' });
    expect(toasts[0]!.action).toBeUndefined();

    // B. Non-recurring local Sent Invitation drag -> Don't send -> "Event moved" + quiet Undo never emailing.
    deps.commitGridTimeChange.mockResolvedValueOnce(makeDoc({ etag: 'W/"3"' }));
    await dispatchAndRun({
      type: 'openGridTimeChange',
      event: ev,
      timeChange: { kind: 'move', start: '2026-12-24T12:00:00' },
      snapshot: doc,
      detailsStatus: 'ready',
    });
    await dispatchAndRun({ type: 'confirmInvite', send: false });
    expect(deps.commitGridTimeChange).toHaveBeenLastCalledWith(
      ev,
      doc,
      { kind: 'move', start: '2026-12-24T12:00:00' },
      TZ,
      undefined,
      undefined,
    );
    expect(toasts[1]).toMatchObject({
      message: 'Event moved',
      action: expect.objectContaining({ label: 'Undo' }),
    });
    await toasts[1]!.action!.run();
    expect(deps.patchEvent).toHaveBeenCalledWith(
      { id: 'evt_1', etag: 'W/"3"' },
      { start: '2026-12-24T09:00:00', end: '2026-12-24T10:00:00' },
      undefined,
    );

    // C. Mid-flight unmount while createEvent is pending -> settles cleanly into store without firing view-only focus/navigation!
    let resolveCreate!: (doc: CalendarEventDocument) => void;
    deps.createEvent.mockImplementationOnce(
      () =>
        new Promise<CalendarEventDocument>((res) => {
          resolveCreate = res;
        }),
    );
    await dispatchAndRun({ type: 'openNew' });
    await dispatchAndRun({ type: 'updateEditorField', patch: { summary: 'In-flight event' } });
    expect(slot.getState().hasDirtyDraft).toBe(true);

    const submitPromise = dispatchAndRun({ type: 'submit' });
    expect(store.getState().session.pendingOp?.kind).toBe('createEvent');

    // View unmounts mid-flight (Pillar switch to Mail).
    mounted = false;
    await dispatchAndRun({ type: 'unmountView' });
    expect(store.getState().session.active.kind).toBe('idle');
    expect(store.getState().session.preservedDraft).not.toBeNull();
    expect(store.getState().session.pendingOp?.kind).toBe('createEvent');

    (effects.restoreCalendarFocus as ReturnType<typeof vi.fn>).mockClear();
    (effects.navigateToDate as ReturnType<typeof vi.fn>).mockClear();

    resolveCreate(
      makeDoc({
        id: 'evt_new_9',
        wall_start: '2026-12-30T10:00:00',
        start: '2026-12-30T10:00:00Z',
      }),
    );
    await submitPromise;

    // Pending op and preserved draft cleared cleanly, Shell draft dot cleared, no hijacked navigation/focus!
    expect(store.getState().session.pendingOp).toBeNull();
    expect(store.getState().session.preservedDraft).toBeNull();
    expect(slot.getState().hasDirtyDraft).toBe(false);
    expect(effects.navigateToDate).not.toHaveBeenCalled();
    expect(effects.restoreCalendarFocus).not.toHaveBeenCalled();

    store.dispose();
  });

  it('settles declineOnDelete failures cleanly without Trash toast and handles scheduleDelete failures with error toast', async () => {
    const { deps, toasts } = makeFakeDeps();
    const settlements: CalendarMutationSettlement[] = [];
    const effects: CalendarEventSessionEffects = {
      onEventRemoved: vi.fn(),
    };

    const executor = createCalendarEventSessionExecutor({
      queryClient,
      userID: USER_ID,
      getTimezone: () => TZ,
      effects,
      deps,
      onSettlement: (settlement) => {
        settlements.push(settlement);
        return [];
      },
    });

    deps.sendDeleteImmediate.mockRejectedValueOnce(
      new APIError(502, 'smtp_error', 'SMTP relay unavailable'),
    );
    await executor.executeIntents([
      {
        kind: 'declineOnDelete',
        opID: 40,
        item: {
          id: 'evt_fail',
          etag: 'W/"1"',
          title: 'Failed decline',
          decline: { notify: true, comment: 'Cannot attend' },
        },
      },
    ]);
    expect(settlements).toEqual([
      { opID: 40, ok: false, status: 502, code: 'smtp_error', message: 'SMTP relay unavailable' },
    ]);
    expect(effects.onEventRemoved).not.toHaveBeenCalled();
    expect(toasts).toEqual([]);

    deps.sendDeleteImmediate.mockRejectedValueOnce(new Error('Network offline'));
    await executor.executeIntents([
      {
        kind: 'scheduleDelete',
        item: { id: 'evt_net_err', etag: 'W/"1"', title: 'Offline delete' },
      },
    ]);
    expect(toasts).toEqual([
      {
        message: 'Could not delete the event',
        detail: 'Network offline',
        tone: 'error',
      },
    ]);
  });

  it('wires default apiClient transport safely (omitting empty invitations.to and extracting X-Outpost-Trash-Id)', async () => {
    const toasts: ToastOptions[] = [];
    const settlements: CalendarMutationSettlement[] = [];
    const postSpy = vi.spyOn(apiClient, 'POST');

    postSpy.mockResolvedValueOnce({
      data: makeDoc({ id: 'evt_post_1' }),
      error: undefined,
      response: new Response(null, { status: 201 }),
    } as never);
    postSpy.mockResolvedValueOnce({
      data: makeDoc({ id: 'evt_post_2', participation: 'declined' }),
      error: undefined,
      response: new Response(null, {
        status: 200,
        headers: { 'X-Outpost-Trash-Id': 'trash_hdr_42' },
      }),
    } as never);

    const restoreSpy = vi.fn(async () => undefined);
    const executor = createCalendarEventSessionExecutor({
      queryClient,
      userID: USER_ID,
      getTimezone: () => TZ,
      deps: {
        showToast: (opts) => {
          toasts.push(opts);
          return `t-${toasts.length}`;
        },
        restoreTrashedEvent: restoreSpy,
        dismissRestoreToasts: vi.fn(),
      },
      onSettlement: (s) => {
        settlements.push(s);
        return [];
      },
    });

    // Empty `to: []` on createEvent must NOT pass send_invitations_from/to query params.
    await executor.executeIntents([
      {
        kind: 'createEvent',
        opID: 50,
        body: {
          summary: 'Quiet create',
          calendar_id: 'cal_local',
          start: '2026-12-24T10:00:00',
          end: '2026-12-24T11:00:00',
          timezone: TZ,
        },
        idempotencyKey: 'idem-50',
        invitations: { from: 'id_primary', to: [] },
      },
    ]);
    expect(postSpy).toHaveBeenNthCalledWith(1, '/api/v1/calendar/events', {
      body: expect.objectContaining({ summary: 'Quiet create' }),
      params: { header: { 'Idempotency-Key': 'idem-50' } },
    });

    // Declined respondToInvitation reads X-Outpost-Trash-Id from response headers for Undo.
    await executor.executeIntents([
      {
        kind: 'respondToInvitation',
        opID: 51,
        eventID: 'evt_post_2',
        etag: 'W/"1"',
        title: 'Weekly sync',
        status: 'declined',
        scope: 'occurrence',
        recurrenceID: '2026-12-24T09:00:00Z',
        body: {
          status: 'declined',
          scope: 'occurrence',
          recurrence_id: '2026-12-24T09:00:00Z',
          notify: false,
        },
        idempotencyKey: 'idem-51',
      },
    ]);
    expect(settlements.map((s) => s.opID)).toEqual([50, 51]);
    expect(toasts).toHaveLength(1);
    await toasts[0]!.action!.run();
    expect(restoreSpy).toHaveBeenCalledWith('trash_hdr_42', true);
  });

  it('integrates no-usable-sender non-recurring and recurring drags end-to-end with the session store', async () => {
    const slot = createCalendarDraftSlot();
    const store = createCalendarEventSessionStore(
      USER_ID,
      makeContext({ senders: [], sendersFailed: false }),
      { draftSlot: slot },
    );
    const { deps, toasts } = makeFakeDeps();
    const executor = createCalendarEventSessionExecutor({
      queryClient,
      userID: USER_ID,
      getTimezone: () => TZ,
      deps,
      onSettlement: (settlement) =>
        store.getState().dispatch({ type: 'settleMutation', settlement }),
    });
    const dispatchAndRun = (cmd: Parameters<ReturnType<typeof store.getState>['dispatch']>[0]) =>
      executor.executeIntents(store.getState().dispatch(cmd));

    // Non-recurring local Sent Invitation with no usable sender -> quiet save + detail + Undo.
    const ev = makeEvent();
    const doc = makeDoc();
    deps.commitGridTimeChange.mockResolvedValueOnce(makeDoc({ etag: 'W/"4"' }));
    await dispatchAndRun({
      type: 'openGridTimeChange',
      event: ev,
      timeChange: { kind: 'resize', end: '2026-12-24T11:30:00' },
      snapshot: doc,
      detailsStatus: 'ready',
    });
    expect(store.getState().session.active.kind).toBe('idle');
    expect(toasts[0]).toMatchObject({
      message: 'Event resized',
      detail: "Attendees weren't emailed.",
      action: expect.objectContaining({ label: 'Undo' }),
    });

    // Recurring local Sent Invitation with no usable sender -> plain non-undo toast + detail.
    const recEv = makeEvent({
      id: 'evt_rec',
      recurring: true,
      recurrence_id: '2026-12-24T09:00:00Z',
      occurrence_details: {
        wall_start: '2026-12-24T09:00:00',
        wall_end: '2026-12-24T10:00:00',
        timezone: TZ,
        end_timezone: TZ,
        attendees: ['alice@example.com'],
        organizer: 'me@example.com',
        alarm_offsets: [],
        other_alarms: 0,
        availability: 'busy',
      },
    });
    const recDoc = makeDoc({
      id: 'evt_rec',
      recurring: true,
      recurrence: { frequency: 'weekly', interval: 1 },
    });
    deps.commitGridTimeChange.mockResolvedValueOnce(makeDoc({ id: 'evt_rec', etag: 'W/"5"' }));
    await dispatchAndRun({
      type: 'openGridTimeChange',
      event: recEv,
      timeChange: { kind: 'move', start: '2026-12-24T12:00:00' },
      snapshot: recDoc,
      detailsStatus: 'ready',
    });
    expect(store.getState().session.active.kind).toBe('editScope');
    await dispatchAndRun({ type: 'submit' });
    expect(store.getState().session.active.kind).toBe('idle');
    expect(toasts[1]).toEqual({
      message: 'Event moved',
      detail: "Attendees weren't emailed.",
      tone: 'neutral',
    });
    expect(toasts[1]!.action).toBeUndefined();

    store.dispose();
  });

  it('normalizes active targets, TanStack Query details states, and invitation senders for useCalendarEventSession', () => {
    expect(getActiveSessionEventTarget({ kind: 'idle' })).toBeNull();
    expect(
      getActiveSessionEventTarget({
        kind: 'details',
        selection: makeEvent({ id: 'evt_7', recurrence_id: '2026-12-24T09:00:00Z' }),
        detailsStatus: 'loading',
        startActionConsumed: false,
        deleteQueued: false,
        error: '',
        conflictStale: false,
        editingRSVP: false,
        inlineScope: 'occurrence',
        proposingCounter: false,
        counterDirty: false,
        counterStatus: '',
      }),
    ).toEqual({ eventID: 'evt_7', recurrenceID: '2026-12-24T09:00:00Z' });

    const doc = makeDoc();
    expect(
      normalizeDetailsRead(false, {
        isPending: true,
        isFetching: false,
        isError: false,
        error: null,
      }),
    ).toEqual({ detailsStatus: 'idle', detailsError: null, snapshot: null });
    expect(
      normalizeDetailsRead(true, {
        isPending: true,
        isFetching: true,
        isError: false,
        error: null,
      }),
    ).toEqual({ detailsStatus: 'loading', detailsError: null, snapshot: null });
    expect(
      normalizeDetailsRead(true, {
        isPending: false,
        isFetching: true,
        isError: true,
        error: new APIError(404, 'not_found', 'Missing'),
        data: doc,
      }),
    ).toEqual({ detailsStatus: 'refetching', detailsError: null, snapshot: doc });
    expect(
      normalizeDetailsRead(true, {
        isPending: false,
        isFetching: false,
        isError: true,
        error: new APIError(412, 'precondition_failed', 'Stale'),
      }),
    ).toEqual({
      detailsStatus: 'error',
      detailsError: { status: 412, message: 'Stale' },
      snapshot: null,
    });
    expect(
      normalizeDetailsRead(true, {
        isPending: false,
        isFetching: false,
        isError: false,
        error: null,
        data: doc,
      }),
    ).toEqual({ detailsStatus: 'ready', detailsError: null, snapshot: doc });

    expect(
      normalizeInvitationSenders({
        senders: [
          {
            id: 'id_1',
            account_id: 'acc_1',
            email: 'me@example.com',
            display_name: 'Me',
            is_primary: true,
          } as never,
        ],
        ownEmails: ['me@example.com'],
        accounts: [
          {
            id: 'acc_1',
            email: 'me@example.com',
            has_smtp: true,
            state: 'ready',
          } as never,
        ],
        identities: [
          {
            id: 'id_1',
            account_id: 'acc_1',
            email: 'me@example.com',
            display_name: '',
            is_primary: true,
          } as never,
        ],
        failed: false,
      }),
    ).toEqual({
      senders: [
        {
          id: 'id_1',
          account_id: 'acc_1',
          email: 'me@example.com',
          display_name: 'Me',
          is_primary: true,
        },
      ],
      sendersFailed: false,
      ownEmails: ['me@example.com'],
      accounts: [{ id: 'acc_1', email: 'me@example.com', has_smtp: true, state: 'ready' }],
      identities: [{ id: 'id_1', account_id: 'acc_1', email: 'me@example.com', is_primary: true }],
    });

    // Structural context equality prevents render loops on fresh array refs from useInvitationSenders or callers.
    const ctxA = makeContext();
    const ctxB = makeContext({
      visibleDays: [...ctxA.visibleDays],
      calendars: [{ ...ctxA.calendars[0]! }],
      ownEmails: [...(ctxA.ownEmails ?? [])],
      senders: [{ ...ctxA.senders![0]! }],
    });
    expect(areSessionReadContextsEqual(ctxA, ctxB)).toBe(true);
    expect(
      areSessionReadContextsEqual(ctxA, {
        ...ctxB,
        senders: [{ ...ctxA.senders![0]!, email: 'other@example.com' }],
      }),
    ).toBe(false);

    // Details & series queries enforce staleTime: 0 so cached opens always refetch fresh ETag/guests.
    expect(createEventDetailsQueryOptions(USER_ID, 'evt_1')).toMatchObject({
      queryKey: ['calendar', USER_ID, 'event', 'evt_1'],
      enabled: true,
      staleTime: 0,
      refetchOnMount: 'always',
    });
    expect(createSeriesDetailsQueryOptions(USER_ID, 'evt_1', true)).toMatchObject({
      queryKey: ['calendar', USER_ID, 'event', 'evt_1'],
      enabled: true,
      staleTime: 0,
      refetchOnMount: 'always',
    });
  });

  it('settles 412 at the invite step BEFORE refetching so retrying Send uses the rebased ETag v2', async () => {
    const slot = createCalendarDraftSlot();
    const store = createCalendarEventSessionStore(USER_ID, makeContext(), { draftSlot: slot });
    const { deps } = makeFakeDeps();

    const docV1 = makeDoc({ etag: 'W/"1"', summary: 'Design review' });
    const docV2 = makeDoc({ etag: 'W/"2"', summary: 'Design review' });
    const evV1 = makeEvent({ etag: 'W/"1"' });

    // Simulate TanStack Query refetching details synchronously during invalidateQueries,
    // which immediately pushes docV2 into syncContext (just like the mounted React hook).
    const origInvalidate = queryClient.invalidateQueries.bind(queryClient);
    vi.spyOn(queryClient, 'invalidateQueries').mockImplementation(async (filters) => {
      const key = filters?.queryKey;
      if (
        Array.isArray(key) &&
        key[0] === 'calendar' &&
        key[1] === USER_ID &&
        key[2] === 'event' &&
        key[3] === 'evt_1'
      ) {
        store.getState().dispatch({
          type: 'syncContext',
          context: { snapshot: docV2, detailsStatus: 'ready' },
        });
      }
      return origInvalidate(filters);
    });

    deps.patchEvent
      .mockRejectedValueOnce(new APIError(412, 'precondition_failed', 'Event changed elsewhere'))
      .mockResolvedValueOnce(makeDoc({ etag: 'W/"3"', summary: 'Updated review' }));

    const executor = createCalendarEventSessionExecutor({
      queryClient,
      userID: USER_ID,
      getTimezone: () => TZ,
      deps,
      onSettlement: (settlement) =>
        store.getState().dispatch({ type: 'settleMutation', settlement }),
    });
    const dispatchAndRun = (cmd: Parameters<ReturnType<typeof store.getState>['dispatch']>[0]) =>
      executor.executeIntents(store.getState().dispatch(cmd));

    // Open full edit on Sent Invitation, change title, submit -> enters invite step.
    await dispatchAndRun({
      type: 'openEdit',
      event: evV1,
      snapshot: docV1,
      preferQuickEdit: false,
    });
    await dispatchAndRun({ type: 'updateEditorField', patch: { summary: 'Updated review' } });
    await dispatchAndRun({ type: 'submit' });
    expect(store.getState().session.active.kind).toBe('invite');

    // First Send hits 412 -> MUST settle conflictStale BEFORE refetching so docV2 rebases invite & editor!
    await dispatchAndRun({ type: 'confirmInvite', send: true });
    expect(store.getState().session.active.kind).toBe('invite');
    expect(deps.patchEvent).toHaveBeenNthCalledWith(
      1,
      { id: 'evt_1', etag: 'W/"1"' },
      expect.objectContaining({ summary: 'Updated review' }),
      expect.objectContaining({ send_invitations_from: 'id_primary' }),
    );

    // Retry Send -> MUST send the rebased ETag W/"2", NOT stale W/"1"!
    await dispatchAndRun({ type: 'confirmInvite', send: true });
    expect(deps.patchEvent).toHaveBeenNthCalledWith(
      2,
      { id: 'evt_1', etag: 'W/"2"' },
      expect.objectContaining({ summary: 'Updated review' }),
      expect.objectContaining({ send_invitations_from: 'id_primary' }),
    );
    expect(store.getState().session.active.kind).toBe('idle');

    store.dispose();
  });

  it('keeps post-mutation cache writes, onSaved scope check, empty-recipient delete guard, and view-effect isolation sound', async () => {
    const { deps } = makeFakeDeps();
    const settlements: CalendarMutationSettlement[] = [];
    const onSaved = vi.fn();

    const executor = createCalendarEventSessionExecutor({
      queryClient,
      userID: USER_ID,
      getTimezone: () => TZ,
      effects: { onSaved },
      deps,
      onSettlement: (s) => {
        settlements.push(s);
        return [];
      },
    });

    // 1. patchEvent checks `!intent.scope` (pre-edit recurring state), NOT `patched.recurring`.
    deps.patchEvent.mockResolvedValueOnce(makeDoc({ id: 'evt_now_rec', recurring: true }));
    await executor.executeIntents([
      {
        kind: 'patchEvent',
        opID: 60,
        eventID: 'evt_now_rec',
        etag: 'W/"1"',
        body: { recurrence: { frequency: 'weekly', interval: 1 } },
      },
    ]);
    expect(onSaved).toHaveBeenCalledTimes(1);

    deps.patchEvent.mockResolvedValueOnce(makeDoc({ id: 'evt_was_rec', recurring: false }));
    await executor.executeIntents([
      {
        kind: 'patchEvent',
        opID: 61,
        eventID: 'evt_was_rec',
        etag: 'W/"1"',
        body: { summary: 'No longer repeating' },
        scope: 'series',
      },
    ]);
    expect(onSaved).toHaveBeenCalledTimes(1);

    // 2. Non-declined respondToInvitation and proposeNewTime write fresh docs to details cache.
    const rsvpDoc = makeDoc({ id: 'evt_rsvp_cache', etag: 'W/"8"', participation: 'tentative' });
    deps.respondToInvitation.mockResolvedValueOnce({ event: rsvpDoc });
    await executor.executeIntents([
      {
        kind: 'respondToInvitation',
        opID: 62,
        eventID: 'evt_rsvp_cache',
        etag: 'W/"7"',
        status: 'tentative',
        body: { status: 'tentative' },
        idempotencyKey: 'idem-62',
      },
    ]);
    expect(
      queryClient.getQueryData<CalendarEventDocument>([
        'calendar',
        USER_ID,
        'event',
        'evt_rsvp_cache',
      ]),
    ).toEqual(rsvpDoc);

    const counterDoc = makeDoc({ id: 'evt_counter_cache', etag: 'W/"9"' });
    deps.proposeNewTime.mockResolvedValueOnce(counterDoc);
    await executor.executeIntents([
      {
        kind: 'proposeNewTime',
        opID: 63,
        eventID: 'evt_counter_cache',
        etag: 'W/"8"',
        body: {
          start: '2026-12-24T15:00:00',
          end: '2026-12-24T16:00:00',
          all_day: false,
          timezone: TZ,
          status: 'tentative',
        },
      },
    ]);
    expect(
      queryClient.getQueryData<CalendarEventDocument>([
        'calendar',
        USER_ID,
        'event',
        'evt_counter_cache',
      ]),
    ).toEqual(counterDoc);

    // 3. scheduleDelete with sendFrom but empty sendTo: [] strips invitation fields before immediate DELETE.
    await executor.executeIntents([
      {
        kind: 'scheduleDelete',
        item: {
          id: 'evt_empty_to',
          etag: 'W/"1"',
          title: 'Quiet delete',
          sendFrom: 'id_primary',
          sendTo: [],
        },
      },
    ]);
    expect(deps.holdDeleteWithUndo).not.toHaveBeenCalled();
    expect(deps.sendDeleteImmediate).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'evt_empty_to',
        sendFrom: undefined,
        sendTo: undefined,
      }),
      expect.any(Function),
    );

    // 4. Error in view effect onSaved must settle ok: true and NOT misreport a failed save!
    onSaved.mockImplementationOnce(() => {
      throw new Error('view callback boom');
    });
    await expect(
      executor.executeIntents([
        {
          kind: 'createEvent',
          opID: 64,
          body: {
            summary: 'Already created',
            calendar_id: 'cal_local',
            start: '2026-12-24T10:00:00',
            end: '2026-12-24T11:00:00',
            timezone: TZ,
          },
          idempotencyKey: 'idem-64',
        },
      ]),
    ).rejects.toThrow('view callback boom');
    expect(settlements.filter((s) => s.opID === 64)).toEqual([
      expect.objectContaining({ opID: 64, ok: true }),
    ]);
  });

  it('rolls back a cleared preservedDraft symmetrically when immediate DELETE fails (unless replaced by a newer draft)', async () => {
    const slot = createCalendarDraftSlot();
    const store = createCalendarEventSessionStore(USER_ID, makeContext(), { draftSlot: slot });
    const { deps, toasts } = makeFakeDeps();

    const soloEvent = makeEvent({
      id: 'evt_solo_del',
      etag: 'W/"1"',
      summary: 'Solo errand',
      has_guests: false,
    });
    const soloDoc = makeDoc({
      id: 'evt_solo_del',
      etag: 'W/"1"',
      summary: 'Solo errand',
      has_guests: false,
      attendees: [],
      attendee_statuses: [],
    });

    const executor = createCalendarEventSessionExecutor({
      queryClient,
      userID: USER_ID,
      getTimezone: () => TZ,
      deps,
      onSettlement: (settlement) =>
        store.getState().dispatch({ type: 'settleMutation', settlement }),
      onRollbackImmediateDelete: (draft) => {
        store.getState().dispatch({ type: 'rollbackImmediateDelete', draft });
      },
    });
    const dispatchAndRun = (cmd: Parameters<ReturnType<typeof store.getState>['dispatch']>[0]) =>
      executor.executeIntents(store.getState().dispatch(cmd));

    // Create a dirty preservedDraft on evt_solo_del by opening Edit, editing, then opening Details.
    await dispatchAndRun({
      type: 'openEdit',
      event: soloEvent,
      snapshot: soloDoc,
      preferQuickEdit: false,
    });
    await dispatchAndRun({
      type: 'updateEditorField',
      patch: { summary: 'Solo errand (unsaved draft)' },
    });
    await dispatchAndRun({
      type: 'openEvent',
      event: soloEvent,
      snapshot: soloDoc,
      detailsStatus: 'ready',
    });
    expect(store.getState().session.preservedDraft?.kind).toBe('editor');
    expect(slot.getState().hasDirtyDraft).toBe(true);

    // Server rejects immediate DELETE -> executor toasts error AND restores preservedDraft + Shell draft dot!
    deps.sendDeleteImmediate.mockRejectedValueOnce(
      new APIError(500, 'internal', 'Database unavailable'),
    );
    await dispatchAndRun({ type: 'startDetailsAction', action: 'delete' });
    expect(toasts).toContainEqual({
      message: 'Could not delete the event',
      detail: 'Database unavailable',
      tone: 'error',
    });
    const restoredDraft = store.getState().session.preservedDraft;
    expect(restoredDraft?.kind).toBe('editor');
    if (restoredDraft?.kind === 'editor') {
      expect(restoredDraft.fields.summary).toBe('Solo errand (unsaved draft)');
    }
    expect(slot.getState().hasDirtyDraft).toBe(true);

    // If a newer draft takes its place before DELETE fails, rollback must NOT clobber the newer draft.
    let rejectDelete!: (err: unknown) => void;
    deps.sendDeleteImmediate.mockImplementationOnce(
      () =>
        new Promise<string | undefined>((_res, rej) => {
          rejectDelete = rej;
        }),
    );
    await dispatchAndRun({
      type: 'openEvent',
      event: soloEvent,
      snapshot: soloDoc,
      detailsStatus: 'ready',
    });
    const deletePromise = dispatchAndRun({ type: 'startDetailsAction', action: 'delete' });
    expect(store.getState().session.preservedDraft).toBeNull();
    expect(slot.getState().hasDirtyDraft).toBe(false);

    // User immediately starts a brand-new dirty draft while DELETE is still in flight.
    await dispatchAndRun({ type: 'openNew' });
    await dispatchAndRun({ type: 'updateEditorField', patch: { summary: 'Newer draft' } });
    expect(slot.getState().hasDirtyDraft).toBe(true);

    await vi.waitFor(() => expect(typeof rejectDelete).toBe('function'));
    rejectDelete(new APIError(500, 'internal', 'Delete failed later'));
    await deletePromise;

    // Newer active draft stays intact and preservedDraft remains null.
    expect(store.getState().session.preservedDraft).toBeNull();
    const newerActive = store.getState().session.active;
    expect(newerActive.kind).toBe('editor');
    if (newerActive.kind === 'editor') {
      expect(newerActive.fields.summary).toBe('Newer draft');
    }

    store.dispose();
  });

  it('disables the event detail query while declineOnDelete is in flight and re-enables on failure', () => {
    const slot = createCalendarDraftSlot();
    const store = createCalendarEventSessionStore(USER_ID, makeContext(), { draftSlot: slot });

    const receivedEvent = makeEvent({
      id: 'evt_recv_del',
      etag: 'W/"1"',
      participation: 'accepted',
    });
    const receivedDoc = makeDoc({
      id: 'evt_recv_del',
      etag: 'W/"1"',
      organizer: 'organizer@example.org',
      participation: 'accepted',
      attendees: ['me@example.com', 'organizer@example.org'],
      attendee_statuses: [
        { email: 'me@example.com', status: 'accepted', is_self: true },
        { email: 'organizer@example.org', status: 'accepted', is_self: false },
      ],
    });

    store.getState().dispatch({
      type: 'openEvent',
      event: receivedEvent,
      snapshot: receivedDoc,
      detailsStatus: 'ready',
    });
    store.getState().dispatch({ type: 'startDetailsAction', action: 'delete' });
    expect(store.getState().session.active.kind).toBe('decline');
    store.getState().dispatch({ type: 'toggleDeclineNote', open: true });
    store.getState().dispatch({ type: 'setDeclineNote', note: 'Out of office' });

    const beforeTarget = getActiveSessionEventTarget(store.getState().session.active);
    expect(isEventDetailsQueryEnabled(beforeTarget, store.getState().session.pendingOp)).toBe(true);
    expect(
      createEventDetailsQueryOptions(
        USER_ID,
        beforeTarget!.eventID,
        beforeTarget!.recurrenceID,
        isEventDetailsQueryEnabled(beforeTarget, store.getState().session.pendingOp),
      ).enabled,
    ).toBe(true);

    // Confirming decline-on-delete puts pendingOp into declineOnDelete -> detail query MUST disable!
    const intents = store
      .getState()
      .dispatch({ type: 'confirmDecline', notify: true, note: 'Out of office' });
    const opID = intents[0]?.kind === 'declineOnDelete' ? intents[0].opID : -1;
    expect(opID).toBeGreaterThan(0);
    expect(store.getState().session.pendingOp?.kind).toBe('declineOnDelete');

    const duringTarget = getActiveSessionEventTarget(store.getState().session.active);
    const duringEnabled = isEventDetailsQueryEnabled(
      duringTarget,
      store.getState().session.pendingOp,
    );
    expect(duringEnabled).toBe(false);
    expect(
      createEventDetailsQueryOptions(
        USER_ID,
        duringTarget!.eventID,
        duringTarget!.recurrenceID,
        duringEnabled,
      ).enabled,
    ).toBe(false);

    // On failure, decline dialog & typed note stay open and detail query re-enables.
    store.getState().dispatch({
      type: 'settleMutation',
      settlement: { opID, ok: false, status: 500, message: 'Server error' },
    });
    const failedDecline = store.getState().session.active;
    expect(failedDecline.kind).toBe('decline');
    if (failedDecline.kind === 'decline') {
      expect(failedDecline.note).toBe('Out of office');
    }
    const afterTarget = getActiveSessionEventTarget(store.getState().session.active);
    expect(isEventDetailsQueryEnabled(afterTarget, store.getState().session.pendingOp)).toBe(true);

    store.dispose();
  });
});
