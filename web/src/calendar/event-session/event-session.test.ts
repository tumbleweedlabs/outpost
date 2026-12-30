// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { createWallClock } from '../../lib/wall-clock';
import { validEventDuration } from '../shared-rules';
import { createCalendarDraftSlot, hasCalendarDraftInSlot } from './draft-slot';
import {
  allDayEndToExclusive,
  allDayEndToInclusive,
  applyQuickStartChange,
  createCalendarEventSessionRegistry,
  desktopNewEventRange,
  hasDirtyDraft,
  isEditorDirtyForPhoneBack,
  isEditorDirtyForShell,
  isPhoneQuickCreateSheetDirty,
  resolveQuickEndChange,
  selectDeclineCapabilities,
  selectDetailsGuestList,
  selectDetailsRSVPInfo,
  selectEditorNoSenderNotice,
  selectInviteViewInfo,
  toggleEventAllDay,
  validateEventDraftTiming,
  validateQuickTiming,
  wallTime,
  type CalendarEvent,
  type CalendarEventDocument,
  type CalendarMailAccount,
  type CalendarResource,
  type CalendarSenderIdentity,
  type CalendarSessionReadContext,
  type CreateDraft,
  type InvitationPlan,
} from './index';

const CAL_PRIMARY: CalendarResource = {
  id: 'cal-1',
  name: 'Personal',
  color: '#3b82f6',
  hidden: false,
  read_only: false,
  sync_connection_id: undefined,
} as CalendarResource;

const CAL_WORK: CalendarResource = {
  id: 'cal-2',
  name: 'Work',
  color: '#10b981',
  hidden: false,
  read_only: false,
  sync_connection_id: undefined,
} as CalendarResource;

const CAL_EXTRA: CalendarResource = {
  id: 'cal-3',
  name: 'Side Projects',
  color: '#f59e0b',
  hidden: false,
  read_only: false,
  sync_connection_id: undefined,
} as CalendarResource;

function makeContext(
  overrides: Partial<CalendarSessionReadContext> = {},
): CalendarSessionReadContext {
  return {
    date: '2027-03-16',
    today: '2027-03-16',
    visibleDays: ['2027-03-15', '2027-03-16', '2027-03-17'],
    timezone: 'UTC',
    calendars: [CAL_PRIMARY, CAL_WORK, CAL_EXTRA],
    defaultCalendarID: 'cal-1',
    preferencesSettled: true,
    ...overrides,
  };
}

function makeEvent(overrides: Partial<CalendarEvent> = {}): CalendarEvent {
  return {
    id: 'evt-1',
    etag: 'etag-1',
    calendar_id: 'cal-1',
    summary: 'Design review',
    start: '2027-03-16T10:00:00Z',
    end: '2027-03-16T11:00:00Z',
    recurring: false,
    ...overrides,
  } as CalendarEvent;
}

function makeSnapshot(overrides: Partial<CalendarEventDocument> = {}): CalendarEventDocument {
  return {
    id: 'evt-1',
    etag: 'etag-1',
    calendar_id: 'cal-1',
    summary: 'Design review',
    start: '2027-03-16T10:00:00Z',
    end: '2027-03-16T11:00:00Z',
    wall_start: '2027-03-16T10:00:00',
    wall_end: '2027-03-16T11:00:00',
    timezone: 'UTC',
    end_timezone: 'UTC',
    recurring: false,
    availability: 'busy',
    attendees: [],
    alarm_offsets: [],
    other_alarms: 0,
    ...overrides,
  } as CalendarEventDocument;
}

function makeQuickDraft(overrides: Partial<CreateDraft> = {}): CreateDraft {
  return {
    day: '2027-03-16',
    start: 10 * 60,
    end: 11 * 60,
    allDay: false,
    summary: '',
    calendar_id: 'cal-1',
    ...overrides,
  };
}

function makeHarness(
  options: {
    context?: Partial<CalendarSessionReadContext>;
    now?: Date;
  } = {},
) {
  const slot = createCalendarDraftSlot();
  let keySeq = 0;
  const fixedNow = options.now ?? new Date('2027-03-16T13:25:00Z');
  const registry = createCalendarEventSessionRegistry({
    draftSlot: slot,
    now: () => fixedNow,
    newRetryKey: () => `retry-key-${++keySeq}`,
  });
  const baseContext = makeContext(options.context);
  const storeA = registry.getStore('user-a', baseContext);
  return { slot, registry, storeA, baseContext };
}

describe('event-session pure timing helpers (migrated from event-timing & quick-time)', () => {
  it('converts exclusive API all-day End dates to inclusive UI dates and back', () => {
    expect(allDayEndToInclusive('2027-03-17')).toBe('2027-03-16');
    expect(allDayEndToExclusive('2027-03-16')).toBe('2027-03-17');
    expect(allDayEndToInclusive('2027-03-18')).toBe('2027-03-17');
    expect(allDayEndToExclusive('2027-03-17')).toBe('2027-03-18');
    expect(allDayEndToInclusive('2028-03-01')).toBe('2028-02-29');
    expect(allDayEndToExclusive('2028-02-29')).toBe('2028-03-01');
    expect(allDayEndToInclusive('2027-01-01')).toBe('2026-12-31');
    expect(allDayEndToExclusive('2026-12-31')).toBe('2027-01-01');
    expect(allDayEndToInclusive('')).toBe('');
    expect(allDayEndToExclusive('')).toBe('');
    expect(allDayEndToInclusive('2027-02-30')).toBe('');
    expect(allDayEndToExclusive('not-a-date')).toBe('');
  });

  it('remembers timed Start/End clock times across All day round-trips and never produces End < Start', () => {
    const toAllDay = toggleEventAllDay(
      { start: '2027-03-16T14:00:00', end: '2027-03-16T15:30:00', allDay: false },
      true,
    );
    expect(toAllDay.allDay).toBe(true);
    expect(toAllDay.start).toBe('2027-03-16');
    expect(toAllDay.end).toBe('2027-03-17');
    expect(toAllDay.remembered).toEqual({
      startTime: '14:00:00',
      endTime: '15:30:00',
      endsAtNextMidnight: false,
    });

    const backToTimed = toggleEventAllDay(toAllDay, false, toAllDay.remembered);
    expect(backToTimed.allDay).toBe(false);
    expect(backToTimed.start).toBe('2027-03-16T14:00:00');
    expect(backToTimed.end).toBe('2027-03-16T15:30:00');

    const lateAllDay = toggleEventAllDay(
      { start: '2027-03-16T23:00:00', end: '2027-03-17T00:00:00', allDay: false },
      true,
    );
    expect(lateAllDay.start).toBe('2027-03-16');
    expect(lateAllDay.end).toBe('2027-03-17');
    expect(lateAllDay.remembered?.endsAtNextMidnight).toBe(true);
    const lateTimed = toggleEventAllDay(lateAllDay, false, lateAllDay.remembered);
    expect(lateTimed.start).toBe('2027-03-16T23:00:00');
    expect(lateTimed.end).toBe('2027-03-17T00:00:00');

    const degenerate = toggleEventAllDay(
      { start: '2027-03-16', end: '2027-03-16', allDay: true },
      false,
    );
    expect(degenerate.start).toBe('2027-03-16T09:00:00');
    expect(degenerate.end).toBe('2027-03-16T10:00:00');
    expect(validEventDuration(degenerate.start, degenerate.end, false)).toBe(3_600_000);

    const inverted = toggleEventAllDay(
      { start: '2027-03-16', end: '2027-03-14', allDay: true },
      false,
    );
    expect(inverted.start).toBe('2027-03-16T09:00:00');
    expect(inverted.end).toBe('2027-03-16T10:00:00');

    const multiAllDay = toggleEventAllDay(
      { start: '2027-03-16T14:00:00', end: '2027-03-17T10:00:00', allDay: false },
      true,
    );
    expect(multiAllDay.end).toBe('2027-03-18');
    const shortened = toggleEventAllDay(
      { start: '2027-03-16', end: '2027-03-17', allDay: true },
      false,
      multiAllDay.remembered,
    );
    expect(shortened.start).toBe('2027-03-16T14:00:00');
    expect(shortened.end).toBe('2027-03-16T15:00:00');

    const emptyAllDay = toggleEventAllDay(
      { start: '2027-03-16T14:00:00', end: '', allDay: false },
      true,
    );
    expect(emptyAllDay.end).toBe('');
    const emptyTimed = toggleEventAllDay(emptyAllDay, false, emptyAllDay.remembered);
    expect(emptyTimed.start).toBe('2027-03-16T14:00:00');
    expect(emptyTimed.end).toBe('');
  });

  it('validates editor draft timing for timed and all-day events while allowing empty End', () => {
    expect(
      validateEventDraftTiming({
        start: '2027-03-16T09:00:00',
        end: '2027-03-16T10:00:00',
        allDay: false,
      }),
    ).toBeUndefined();
    expect(
      validateEventDraftTiming({ start: '2027-03-16T09:00:00', end: '', allDay: false }),
    ).toBeUndefined();
    expect(
      validateEventDraftTiming({ start: '2027-03-16', end: '2027-03-17', allDay: true }),
    ).toBeUndefined();
    expect(
      validateEventDraftTiming({ start: '2027-03-16', end: '', allDay: true }),
    ).toBeUndefined();
    expect(
      validateEventDraftTiming({
        start: '2027-03-16T10:00:00',
        end: '2027-03-16T09:00:00',
        allDay: false,
      }),
    ).toEqual({ field: 'end', message: 'End must be after start.' });
    expect(
      validateEventDraftTiming({
        start: '2027-03-16T10:00:00',
        end: '2027-03-16T10:00:00',
        allDay: false,
      }),
    ).toEqual({ field: 'end', message: 'End must be after start.' });
    expect(
      validateEventDraftTiming({ start: '2027-03-16', end: '2027-03-16', allDay: true }),
    ).toEqual({ field: 'end', message: 'End date must be on or after the start date.' });
    expect(validateEventDraftTiming({ start: '', end: '', allDay: false })).toEqual({
      field: 'start',
      message: 'Choose a start date and time.',
    });
    expect(validateEventDraftTiming({ start: '', end: '', allDay: true })).toEqual({
      field: 'start',
      message: 'Choose a start date.',
    });
  });

  it('computes desktopNewEventRange anchored to today when visible or viewedDate otherwise', () => {
    const utc = createWallClock('UTC').wallClock;
    const now = new Date('2027-03-16T13:25:00Z');
    expect(
      desktopNewEventRange(
        now,
        utc,
        '2027-03-16',
        ['2027-03-15', '2027-03-16', '2027-03-17'],
        '2027-03-16',
      ),
    ).toEqual({ start: '2027-03-16T14:00:00', end: '2027-03-16T15:00:00' });

    expect(desktopNewEventRange(now, utc, '2027-04-05', ['2027-04-05'], '2027-03-16')).toEqual({
      start: '2027-04-05T14:00:00',
      end: '2027-04-05T15:00:00',
    });

    const late = new Date('2027-03-16T22:30:00Z');
    expect(desktopNewEventRange(late, utc, '2027-04-05', ['2027-04-05'], '2027-03-16')).toEqual({
      start: '2027-04-05T23:00:00',
      end: '2027-04-06T00:00:00',
    });
  });

  it('clamps quick-form Start near midnight while preserving desired duration, rejects 24:00 Start, and maps midnight End', () => {
    expect(wallTime('2027-03-16', 675)).toBe('2027-03-16T11:15:00');
    expect(wallTime('2027-03-16', 1440)).toBe('2027-03-17T00:00:00');

    expect(applyQuickStartChange(22 * 60, 60)).toEqual({ start: 22 * 60, end: 23 * 60 });
    expect(applyQuickStartChange(23 * 60 + 30, 60)).toEqual({ start: 23 * 60 + 30, end: 1440 });
    expect(applyQuickStartChange(23 * 60 + 45, 60)).toEqual({ start: 23 * 60 + 45, end: 1440 });
    expect(applyQuickStartChange(20 * 60, 60)).toEqual({ start: 20 * 60, end: 21 * 60 });
    expect(applyQuickStartChange(23 * 60 + 59, 60)).toEqual({ start: 23 * 60 + 59, end: 1440 });
    expect(applyQuickStartChange(1440, 60)).toBeUndefined();
    expect(applyQuickStartChange(-15, 60)).toBeUndefined();

    expect(resolveQuickEndChange(0, 23 * 60)).toBe(1440);
    expect(resolveQuickEndChange(0, 0)).toBe(0);
    expect(resolveQuickEndChange(9 * 60, 10 * 60)).toBe(9 * 60);

    expect(validateQuickTiming({ start: 10 * 60, end: 11 * 60, allDay: false })).toBeUndefined();
    expect(validateQuickTiming({ start: 23 * 60 + 30, end: 1440, allDay: false })).toBeUndefined();
    expect(validateQuickTiming({ start: 10 * 60, end: 10 * 60, allDay: false })).toEqual({
      field: 'end',
      message: 'End time must be after start time.',
    });
    expect(validateQuickTiming({ start: 10 * 60, end: 9 * 60, allDay: false })).toEqual({
      field: 'end',
      message: 'End time must be after start time.',
    });
    expect(validateQuickTiming({ start: 1440, end: 1440, allDay: false })).toEqual({
      field: 'start',
      message: 'Start time must be before midnight.',
    });
    expect(validateQuickTiming({ start: 10 * 60, end: 9 * 60, allDay: true })).toBeUndefined();
  });
});

describe('per-User Calendar session store & Shell draft slot binding', () => {
  it('preserves dirty drafts across view unmount/remount while clearing clean drafts on unmount', () => {
    const { slot, storeA } = makeHarness();

    // Clean new event draft drops on unmount.
    storeA.getState().dispatch({ type: 'openNew' });
    expect(storeA.getState().session.active.kind).toBe('editor');
    expect(hasCalendarDraftInSlot(slot.getState(), 'user-a')).toBe(false);

    storeA.getState().dispatch({ type: 'unmountView' });
    expect(storeA.getState().session.active.kind).toBe('idle');
    expect(storeA.getState().session.preservedDraft).toBeNull();
    expect(hasCalendarDraftInSlot(slot.getState(), 'user-a')).toBe(false);

    // Dirty draft persists across unmount -> remount (Pillar switch).
    storeA.getState().dispatch({ type: 'openNew' });
    storeA
      .getState()
      .dispatch({ type: 'updateEditorField', patch: { summary: 'Quarterly review' } });
    expect(hasCalendarDraftInSlot(slot.getState(), 'user-a')).toBe(true);

    storeA.getState().dispatch({ type: 'unmountView' });
    expect(storeA.getState().session.active.kind).toBe('idle');
    expect(storeA.getState().session.preservedDraft?.kind).toBe('editor');
    expect(hasCalendarDraftInSlot(slot.getState(), 'user-a')).toBe(true);

    storeA.getState().dispatch({ type: 'mountView' });
    const resumed = storeA.getState().session.active;
    expect(resumed.kind).toBe('editor');
    if (resumed.kind === 'editor') {
      expect(resumed.fields.summary).toBe('Quarterly review');
    }
    expect(storeA.getState().session.preservedDraft).toBeNull();
    expect(hasCalendarDraftInSlot(slot.getState(), 'user-a')).toBe(true);
  });

  it('clears preserved draft on sign-out so signing back in as the same User has no draft, and isolates across Users', () => {
    const { slot, registry, storeA, baseContext } = makeHarness();

    // User A creates a dirty draft and switches Pillars (suspended into preservedDraft).
    storeA.getState().dispatch({ type: 'openNew' });
    storeA.getState().dispatch({ type: 'updateEditorField', patch: { summary: 'Private plan' } });
    storeA.getState().dispatch({ type: 'unmountView' });
    expect(storeA.getState().session.preservedDraft).not.toBeNull();
    expect(hasCalendarDraftInSlot(slot.getState(), 'user-a')).toBe(true);

    // User B sees no draft and clearing User B does not affect User A.
    const storeB = registry.getStore('user-b', baseContext);
    expect(storeB.getState().session.active.kind).toBe('idle');
    expect(storeB.getState().session.preservedDraft).toBeNull();
    expect(hasCalendarDraftInSlot(slot.getState(), 'user-b')).toBe(false);

    slot.getState().clear('user-b');
    expect(storeA.getState().session.preservedDraft).not.toBeNull();
    expect(hasCalendarDraftInSlot(slot.getState(), 'user-a')).toBe(true);

    // Sign-out for User A clears the Shell draft slot and immediately wipes User A's preserved draft.
    slot.getState().clear('user-a');
    expect(hasCalendarDraftInSlot(slot.getState(), 'user-a')).toBe(false);
    expect(storeA.getState().session.preservedDraft).toBeNull();
    expect(storeA.getState().session.active.kind).toBe('idle');

    // Signing back in as User A finds no draft on mount.
    const storeARejoined = registry.getStore('user-a', baseContext);
    storeARejoined.getState().dispatch({ type: 'mountView' });
    expect(storeARejoined.getState().session.active.kind).toBe('idle');
    expect(storeARejoined.getState().session.preservedDraft).toBeNull();

    // Global clear() on user switch wipes every cached user session.
    storeARejoined.getState().dispatch({ type: 'openNew' });
    storeARejoined
      .getState()
      .dispatch({ type: 'updateEditorField', patch: { summary: 'Before global wipe' } });
    slot.getState().clear();
    expect(storeARejoined.getState().session.active.kind).toBe('idle');
    expect(storeARejoined.getState().session.preservedDraft).toBeNull();
  });
});

describe('quickForm (quickCreate and quickEdit) workflows', () => {
  it('preserves desiredDurationMinutes across midnight clamping, rejects 24:00 Start, resolves midnight End, and separates Phone sheet vs Shell dirtiness', () => {
    const { slot, storeA } = makeHarness();

    storeA.getState().dispatch({
      type: 'openQuickCreate',
      draft: makeQuickDraft({ start: 22 * 60, end: 23 * 60 }),
    });

    // Whitespace-only text protects Phone sheet without arming Shell draft dot.
    storeA.getState().dispatch({ type: 'updateQuickField', patch: { summary: '   ' } });
    expect(isPhoneQuickCreateSheetDirty(storeA.getState().session)).toBe(true);
    expect(hasDirtyDraft(storeA.getState().session)).toBe(false);
    expect(hasCalendarDraftInSlot(slot.getState(), 'user-a')).toBe(false);

    // Late-night moves clamp to 1440 while keeping desiredDurationMinutes = 60.
    storeA.getState().dispatch({ type: 'setQuickStart', start: 23 * 60 + 30 });
    let active = storeA.getState().session.active;
    expect(active.kind).toBe('quickForm');
    if (active.kind === 'quickForm') {
      expect(active.draft.start).toBe(23 * 60 + 30);
      expect(active.draft.end).toBe(1440);
      expect(active.desiredDurationMinutes).toBe(60);
    }

    storeA.getState().dispatch({ type: 'setQuickStart', start: 23 * 60 + 45 });
    active = storeA.getState().session.active;
    if (active.kind === 'quickForm') {
      expect(active.draft.start).toBe(23 * 60 + 45);
      expect(active.draft.end).toBe(1440);
      expect(active.desiredDurationMinutes).toBe(60);
    }

    // 24:00 Start is rejected without mutating Start/End.
    storeA.getState().dispatch({ type: 'setQuickStart', start: 1440 });
    active = storeA.getState().session.active;
    if (active.kind === 'quickForm') {
      expect(active.draft.start).toBe(23 * 60 + 45);
      expect(active.draft.end).toBe(1440);
    }

    // Moving back to 20:00 restores the full 1-hour length (20:00 -> 21:00).
    storeA.getState().dispatch({ type: 'setQuickStart', start: 20 * 60 });
    active = storeA.getState().session.active;
    if (active.kind === 'quickForm') {
      expect(active.draft.start).toBe(20 * 60);
      expect(active.draft.end).toBe(21 * 60);
    }

    // Midnight (0) End after positive Start resolves to next-day midnight (1440).
    storeA.getState().dispatch({ type: 'setQuickEnd', end: 0 });
    active = storeA.getState().session.active;
    if (active.kind === 'quickForm') {
      expect(active.draft.end).toBe(1440);
      expect(active.desiredDurationMinutes).toBe(4 * 60);
    }

    // End before Start triggers validation error on submit and bumps focusCue to end-time.
    storeA.getState().dispatch({ type: 'updateQuickField', patch: { summary: 'Late sync' } });
    storeA.getState().dispatch({ type: 'setQuickEnd', end: 19 * 60 });
    const prevSeq = storeA.getState().session.focusSeq;
    const badSubmit = storeA.getState().dispatch({ type: 'submit' });
    expect(badSubmit).toEqual([]);
    active = storeA.getState().session.active;
    expect(active.kind).toBe('quickForm');
    if (active.kind === 'quickForm') {
      expect(active.timingError).toEqual({
        field: 'end',
        message: 'End time must be after start time.',
      });
    }
    expect(storeA.getState().session.focusCue?.target).toBe('end-time');
    expect(storeA.getState().session.focusCue!.seq).toBeGreaterThan(prevSeq);

    // Fixing End and submitting emits fire-and-close optimisticQuickCreate and transitions to idle.
    storeA.getState().dispatch({ type: 'setQuickEnd', end: 21 * 60 });
    const goodSubmit = storeA.getState().dispatch({ type: 'submit' });
    expect(goodSubmit).toEqual([
      {
        kind: 'optimisticQuickCreate',
        draft: expect.objectContaining({
          summary: 'Late sync',
          start: 20 * 60,
          end: 21 * 60,
        }),
        timezone: 'UTC',
      },
    ]);
    expect(storeA.getState().session.active.kind).toBe('idle');
    expect(storeA.getState().session.pendingOp).toBeNull();
    expect(hasCalendarDraftInSlot(slot.getState(), 'user-a')).toBe(false);
  });

  it('allows untouched zero-duration quickEdit to save title/Calendar changes and preserves event timezone on time edits', () => {
    const { storeA } = makeHarness({ context: { timezone: 'America/New_York' } });

    // 1. Untouched zero-duration event can save title & calendar edits without timing validation errors.
    const zeroEvent = makeEvent({
      id: 'evt-zero',
      etag: 'etag-zero',
      summary: 'Milestone',
      start: '2027-03-16T15:00:00Z',
      end: '2027-03-16T15:00:00Z',
    });
    const zeroSnap = makeSnapshot({
      id: 'evt-zero',
      etag: 'etag-zero',
      summary: 'Milestone',
      start: '2027-03-16T15:00:00Z',
      end: '2027-03-16T15:00:00Z',
      wall_start: '2027-03-16T15:00:00',
      wall_end: '2027-03-16T15:00:00',
      timezone: 'UTC',
    });

    storeA.getState().dispatch({ type: 'openEdit', event: zeroEvent, snapshot: zeroSnap });
    expect(storeA.getState().session.active.kind).toBe('quickForm');
    storeA.getState().dispatch({
      type: 'updateQuickField',
      patch: { summary: 'Milestone renamed', calendar_id: 'cal-2' },
    });
    const patchIntents = storeA.getState().dispatch({ type: 'submit' });
    expect(patchIntents).toEqual([
      {
        kind: 'patchEvent',
        opID: 1,
        eventID: 'evt-zero',
        etag: 'etag-zero',
        body: { summary: 'Milestone renamed', calendar_id: 'cal-2' },
      },
    ]);
    storeA.getState().dispatch({ type: 'settleMutation', settlement: { opID: 1, ok: true } });
    expect(storeA.getState().session.active.kind).toBe('idle');

    // 2. QuickEdit on a Tokyo event converts edited viewer clock times back into Asia/Tokyo.
    const tokyoEvent = makeEvent({
      id: 'evt-tokyo',
      etag: 'etag-tokyo',
      summary: 'Tokyo standup',
      start: '2027-03-16T14:00:00Z', // 10:00 EDT in America/New_York, 23:00 JST in Asia/Tokyo
      end: '2027-03-16T15:00:00Z', // 11:00 EDT in America/New_York, 00:00 JST next day
    });
    const tokyoSnap = makeSnapshot({
      id: 'evt-tokyo',
      etag: 'etag-tokyo',
      summary: 'Tokyo standup',
      start: '2027-03-16T14:00:00Z',
      end: '2027-03-16T15:00:00Z',
      wall_start: '2027-03-16T23:00:00',
      wall_end: '2027-03-17T00:00:00',
      timezone: 'Asia/Tokyo',
    });

    storeA.getState().dispatch({ type: 'openEdit', event: tokyoEvent, snapshot: tokyoSnap });
    storeA.getState().dispatch({ type: 'setQuickStart', start: 11 * 60 }); // 11:00-12:00 EDT = 15:00-16:00Z = Mar 17 00:00-01:00 JST
    const tokyoIntents = storeA.getState().dispatch({ type: 'submit' });
    expect(tokyoIntents).toEqual([
      {
        kind: 'patchEvent',
        opID: 2,
        eventID: 'evt-tokyo',
        etag: 'etag-tokyo',
        body: {
          start: '2027-03-17T00:00:00',
          end: '2027-03-17T01:00:00',
        },
      },
    ]);
  });

  it('expands quickCreate via More options preserving dismissedTitleLocations and keeping phoneBackBaseline dirty', () => {
    const { storeA } = makeHarness();

    storeA.getState().dispatch({ type: 'openQuickCreate', draft: makeQuickDraft() });
    storeA.getState().dispatch({
      type: 'updateQuickField',
      patch: { summary: 'Lunch at Cedar', location: 'Cedar Cafe' },
    });
    storeA.getState().dispatch({ type: 'dismissQuickTitleLocation', key: 'lunch\0cedar' });
    storeA.getState().dispatch({ type: 'expandToFullEditor' });

    const active = storeA.getState().session.active;
    expect(active.kind).toBe('editor');
    if (active.kind === 'editor') {
      expect(active.variant).toBe('create');
      expect(active.expanded).toBe(true);
      expect(active.fields.summary).toBe('Lunch at Cedar');
      expect(active.fields.location).toBe('Cedar Cafe');
      expect(active.dismissedTitleLocations).toEqual(['lunch\0cedar']);
      expect(isEditorDirtyForShell(active)).toBe(true);
      expect(isEditorDirtyForPhoneBack(active)).toBe(true);
    }
  });
});

describe('editor baselines, late preference sync, validation, opIDs, retryKeys, and focusCues', () => {
  it('maintains dual new-event baselines for Mail seeds and syncs late calendar_default_id only when user has not picked a Calendar', () => {
    const { slot, storeA } = makeHarness({
      context: { preferencesSettled: false, defaultCalendarID: undefined },
    });

    // Open Mail-seeded new event before preferences settle.
    storeA.getState().dispatch({
      type: 'openNew',
      seed: {
        title: 'Project kickoff',
        description: 'Notes from email',
        linkedEmail: { message_id: 'msg-1', subject: 'Project kickoff', sender: 'Cara' },
        url: 'https://example.test/kickoff',
        location: 'Room 4',
      },
    });

    let active = storeA.getState().session.active;
    expect(active.kind).toBe('editor');
    if (active.kind === 'editor') {
      expect(active.variant).toBe('create');
      expect(active.expanded).toBe(true);
      expect(active.fields.calendar_id).toBe('cal-1');
      // Shell dirtiness is true immediately (dirtyBaseline omits Mail seeds).
      expect(isEditorDirtyForShell(active)).toBe(true);
      expect(hasCalendarDraftInSlot(slot.getState(), 'user-a')).toBe(true);
      // Phone Back baseline includes Mail seeds so Back without edits closes cleanly.
      expect(isEditorDirtyForPhoneBack(active)).toBe(false);
    }

    // Late preference settlement updates calendar_id on fields AND both baselines.
    storeA.getState().dispatch({
      type: 'syncContext',
      context: { preferencesSettled: true, defaultCalendarID: 'cal-2' },
    });
    active = storeA.getState().session.active;
    if (active.kind === 'editor') {
      expect(active.fields.calendar_id).toBe('cal-2');
      expect(active.dirtyBaseline.calendar_id).toBe('cal-2');
      expect(active.phoneBackBaseline.calendar_id).toBe('cal-2');
      expect(isEditorDirtyForPhoneBack(active)).toBe(false);
    }

    // Editing a field marks phoneBackBaseline dirty too.
    storeA.getState().dispatch({ type: 'updateEditorField', patch: { location: 'Room 5' } });
    active = storeA.getState().session.active;
    if (active.kind === 'editor') {
      expect(isEditorDirtyForPhoneBack(active)).toBe(true);
    }

    // Explicit user Calendar pick before preference settlement is NOT overwritten when preferences settle.
    storeA.getState().dispatch({ type: 'dismiss' });
    storeA.getState().dispatch({
      type: 'syncContext',
      context: { preferencesSettled: false, defaultCalendarID: undefined },
    });
    storeA.getState().dispatch({ type: 'openNew' });
    storeA.getState().dispatch({ type: 'updateEditorField', patch: { calendar_id: 'cal-3' } });
    storeA.getState().dispatch({
      type: 'syncContext',
      context: { preferencesSettled: true, defaultCalendarID: 'cal-2' },
    });
    active = storeA.getState().session.active;
    if (active.kind === 'editor') {
      expect(active.fields.calendar_id).toBe('cal-3');
    }
  });

  it('tracks TimeCombobox inputValidity, reminder/recurrence numeric bounds, and monotonic focusCue', () => {
    const { storeA } = makeHarness();

    storeA.getState().dispatch({ type: 'openNew' });
    storeA.getState().dispatch({ type: 'expandToFullEditor' });
    storeA.getState().dispatch({ type: 'updateEditorField', patch: { summary: 'Release prep' } });

    // Unparsed TimeCombobox Start blocks submit and focuses start-time.
    storeA.getState().dispatch({ type: 'setTimeInputValidity', field: 'start', valid: false });
    const seq1 = storeA.getState().session.focusSeq;
    expect(storeA.getState().dispatch({ type: 'submit' })).toEqual([]);
    expect(storeA.getState().session.focusCue).toEqual({ target: 'start-time', seq: seq1 + 1 });

    // Unparsed End blocks submit and focuses end-time (monotonic seq).
    storeA.getState().dispatch({ type: 'setTimeInputValidity', field: 'start', valid: true });
    storeA.getState().dispatch({ type: 'setTimeInputValidity', field: 'end', valid: false });
    expect(storeA.getState().dispatch({ type: 'submit' })).toEqual([]);
    expect(storeA.getState().session.focusCue).toEqual({ target: 'end-time', seq: seq1 + 2 });

    // Toggling allDay clears unparsed timed validity.
    storeA.getState().dispatch({ type: 'toggleEditorAllDay', allDay: true });
    let active = storeA.getState().session.active;
    if (active.kind === 'editor') {
      expect(active.inputValidity).toEqual({ start: true, end: true });
    }
    storeA.getState().dispatch({ type: 'toggleEditorAllDay', allDay: false });

    // Recurrence until before start date is rejected.
    storeA.getState().dispatch({
      type: 'setEditorRecurrence',
      recurrence: { frequency: 'daily', until: '2027-03-10' },
    });
    expect(storeA.getState().dispatch({ type: 'submit' })).toEqual([]);
    expect(storeA.getState().session.focusCue?.target).toBe('recurrence-until');

    // Recurrence interval out of bounds [1..999] is rejected.
    storeA.getState().dispatch({
      type: 'setEditorRecurrence',
      recurrence: { frequency: 'weekly', interval: 1000 },
    });
    expect(storeA.getState().dispatch({ type: 'submit' })).toEqual([]);
    expect(storeA.getState().session.focusCue?.target).toBe('recurrence-interval');

    // Recurrence count out of bounds [1..10000] is rejected.
    storeA.getState().dispatch({
      type: 'setEditorRecurrence',
      recurrence: { frequency: 'weekly', interval: 2, count: 10001 },
    });
    expect(storeA.getState().dispatch({ type: 'submit' })).toEqual([]);
    expect(storeA.getState().session.focusCue?.target).toBe('recurrence-count');

    // Clear recurrence and test reminder numeric bounds (weeks max 4).
    storeA.getState().dispatch({ type: 'setEditorRecurrence', recurrence: undefined });
    storeA.getState().dispatch({
      type: 'setEditorAlarms',
      alarms: [{ key: 7, value: '5', unit: 'weeks' }],
    });
    expect(storeA.getState().dispatch({ type: 'submit' })).toEqual([]);
    expect(storeA.getState().session.focusCue?.target).toBe('alarm');
    expect(storeA.getState().session.focusCue?.key).toBe(7);

    // Fixing alarm value lets submit succeed.
    storeA.getState().dispatch({
      type: 'setEditorAlarms',
      alarms: [{ key: 7, value: '2', unit: 'weeks' }],
    });
    const intents = storeA.getState().dispatch({ type: 'submit' });
    expect(intents).toHaveLength(1);
    expect(intents[0]!.kind).toBe('createEvent');
  });

  it('drops stale opID settlements and manages payload-keyed create retryKeys across retry, edit, success, and cancel', () => {
    const { storeA } = makeHarness();

    storeA.getState().dispatch({ type: 'openNew' });
    storeA.getState().dispatch({ type: 'updateEditorField', patch: { summary: 'Budget sync' } });

    const first = storeA.getState().dispatch({ type: 'submit' });
    expect(first).toHaveLength(1);
    expect(first[0]!.kind).toBe('createEvent');
    if (first[0]!.kind !== 'createEvent') throw new Error('expected createEvent');
    const firstKey = first[0]!.idempotencyKey;
    const firstOpID = first[0]!.opID;

    // Commands while pending are ignored; stale opID settlement is dropped.
    expect(storeA.getState().session.pendingOp).toEqual({
      opID: firstOpID,
      kind: 'createEvent',
      deepLinkKeyAtSubmit: null,
    });
    expect(storeA.getState().dispatch({ type: 'dismiss' })).toEqual([]);
    storeA.getState().dispatch({
      type: 'settleMutation',
      settlement: { opID: firstOpID + 99, ok: true },
    });
    expect(storeA.getState().session.pendingOp).toEqual({
      opID: firstOpID,
      kind: 'createEvent',
      deepLinkKeyAtSubmit: null,
    });

    // Network failure keeps draft open, bumps focusCue to error, and preserves retryKey.
    storeA.getState().dispatch({
      type: 'settleMutation',
      settlement: { opID: firstOpID, ok: false, message: 'Offline' },
    });
    expect(storeA.getState().session.pendingOp).toBeNull();
    expect(storeA.getState().session.focusCue?.target).toBe('error');
    expect(storeA.getState().session.retryKeys.create).toBe(firstKey);

    // Retrying identical payload reuses the exact same retryKey.
    const retrySame = storeA.getState().dispatch({ type: 'submit' });
    expect(retrySame[0]!.kind).toBe('createEvent');
    if (retrySame[0]!.kind !== 'createEvent') throw new Error('expected createEvent');
    expect(retrySame[0]!.idempotencyKey).toBe(firstKey);
    expect(retrySame[0]!.opID).toBe(firstOpID + 1);

    // Fail again, modify payload -> generates a new retryKey.
    storeA.getState().dispatch({
      type: 'settleMutation',
      settlement: { opID: retrySame[0]!.opID, ok: false, message: 'Offline' },
    });
    storeA.getState().dispatch({ type: 'updateEditorField', patch: { summary: 'Budget sync v2' } });
    const retryEdited = storeA.getState().dispatch({ type: 'submit' });
    if (retryEdited[0]!.kind !== 'createEvent') throw new Error('expected createEvent');
    expect(retryEdited[0]!.idempotencyKey).not.toBe(firstKey);

    // Success clears retryKey and transitions to idle.
    storeA.getState().dispatch({
      type: 'settleMutation',
      settlement: { opID: retryEdited[0]!.opID, ok: true },
    });
    expect(storeA.getState().session.active.kind).toBe('idle');
    expect(storeA.getState().session.retryKeys.create).toBeUndefined();

    // Cancel/dismiss also clears any pending retryKey.
    storeA.getState().dispatch({ type: 'openNew' });
    storeA.getState().dispatch({ type: 'updateEditorField', patch: { summary: 'Temporary' } });
    const tempSubmit = storeA.getState().dispatch({ type: 'submit' });
    if (tempSubmit[0]!.kind !== 'createEvent') throw new Error('expected createEvent');
    storeA.getState().dispatch({
      type: 'settleMutation',
      settlement: { opID: tempSubmit[0]!.opID, ok: false, message: 'Failed' },
    });
    expect(storeA.getState().session.retryKeys.create).toBeDefined();
    storeA.getState().dispatch({ type: 'dismiss' });
    expect(storeA.getState().session.retryKeys.create).toBeUndefined();
  });
});

describe('preservedDraft, deep-link preemption, orthogonal replacePrompt, and same-target Edit resume', () => {
  it('survives deep-link preemption and auto-resumes when returning to idle', () => {
    const { slot, storeA } = makeHarness();

    storeA.getState().dispatch({ type: 'openNew' });
    storeA.getState().dispatch({ type: 'updateEditorField', patch: { summary: 'Draft A' } });
    expect(hasCalendarDraftInSlot(slot.getState(), 'user-a')).toBe(true);

    // Deep-link preempts active draft into preservedDraft.
    storeA.getState().dispatch({ type: 'syncContext', context: { deepLinkEventID: 'evt-b' } });
    expect(storeA.getState().session.active.kind).toBe('idle');
    expect(storeA.getState().session.preservedDraft?.kind).toBe('editor');
    expect(hasCalendarDraftInSlot(slot.getState(), 'user-a')).toBe(true);

    // Closing the deep-link auto-resumes Draft A.
    storeA.getState().dispatch({ type: 'syncContext', context: { deepLinkEventID: null } });
    const resumed = storeA.getState().session.active;
    expect(resumed.kind).toBe('editor');
    if (resumed.kind === 'editor') {
      expect(resumed.fields.summary).toBe('Draft A');
    }
    expect(storeA.getState().session.preservedDraft).toBeNull();
  });

  it('keeps quickCreate, quickEdit, and editor mounted underneath replacePrompt and guards clickAway', () => {
    const { storeA } = makeHarness();

    // 1. quickCreate stays mounted underneath replacePrompt.
    storeA.getState().dispatch({ type: 'openQuickCreate', draft: makeQuickDraft() });
    storeA.getState().dispatch({ type: 'updateQuickField', patch: { summary: 'Quick draft A' } });
    storeA.getState().dispatch({
      type: 'openNew',
      seed: { title: 'From Mail' },
    });
    expect(storeA.getState().session.replacePrompt?.kind).toBe('new');
    expect(storeA.getState().session.active.kind).toBe('quickForm');

    // Outside click while replacePrompt is open does nothing.
    expect(storeA.getState().dispatch({ type: 'clickAway' })).toEqual([]);
    expect(storeA.getState().session.active.kind).toBe('quickForm');
    expect(storeA.getState().session.replacePrompt?.kind).toBe('new');

    // Cancelling replacePrompt keeps quickCreate mounted and intact.
    storeA.getState().dispatch({ type: 'cancelReplaceDraft' });
    expect(storeA.getState().session.replacePrompt).toBeNull();
    expect(storeA.getState().session.active.kind).toBe('quickForm');

    // Confirming replacePrompt replaces quickCreate with the seeded editor.
    storeA.getState().dispatch({ type: 'openNew', seed: { title: 'From Mail' } });
    storeA.getState().dispatch({ type: 'confirmReplaceDraft' });
    expect(storeA.getState().session.replacePrompt).toBeNull();
    const seeded = storeA.getState().session.active;
    expect(seeded.kind).toBe('editor');
    if (seeded.kind === 'editor') {
      expect(seeded.fields.summary).toBe('From Mail');
    }

    // 2. editor stays mounted underneath replacePrompt when opening Edit on another event.
    storeA
      .getState()
      .dispatch({ type: 'updateEditorField', patch: { summary: 'Edited Mail Draft' } });
    const eventB = makeEvent({ id: 'evt-b', etag: 'etag-b', summary: 'Other meeting' });
    const snapB = makeSnapshot({ id: 'evt-b', etag: 'etag-b', summary: 'Other meeting' });
    storeA.getState().dispatch({ type: 'openEdit', event: eventB, snapshot: snapB });
    expect(storeA.getState().session.replacePrompt?.kind).toBe('edit');
    expect(storeA.getState().session.active.kind).toBe('editor');

    storeA.getState().dispatch({ type: 'confirmReplaceDraft' });
    expect(storeA.getState().session.replacePrompt).toBeNull();
    const quickEditActive = storeA.getState().session.active;
    expect(quickEditActive.kind).toBe('quickForm');
    if (quickEditActive.kind === 'quickForm') {
      expect(quickEditActive.variant).toBe('edit');
    }

    // 3. quickEdit also stays mounted underneath replacePrompt.
    storeA
      .getState()
      .dispatch({ type: 'updateQuickField', patch: { summary: 'Other meeting edited' } });
    storeA.getState().dispatch({ type: 'openNew', seed: { title: 'Another seed' } });
    expect(storeA.getState().session.replacePrompt?.kind).toBe('new');
    expect(storeA.getState().session.active.kind).toBe('quickForm');
  });

  it('resumes same-target Edit directly without re-prompting scope and retains unsaved edits on 412 stale-ETag conflict', () => {
    const { slot, storeA } = makeHarness();

    const recurringEvent = makeEvent({
      id: 'evt-rec',
      etag: 'etag-old',
      summary: 'Weekly standup',
      recurring: true,
      recurrence_id: '2027-03-16T10:00:00Z',
    });
    const recurringSnap = makeSnapshot({
      id: 'evt-rec',
      etag: 'etag-old',
      summary: 'Weekly standup',
      recurring: true,
      recurrence: { frequency: 'weekly' },
    });

    // User opens recurring event in 'following' scope and makes unsaved edits.
    storeA.getState().dispatch({
      type: 'openEdit',
      event: recurringEvent,
      snapshot: recurringSnap,
      scope: 'following',
      preferQuickEdit: false,
    });
    storeA.getState().dispatch({
      type: 'updateEditorField',
      patch: { summary: 'Weekly standup (moved room)', location: 'Room 9' },
    });

    // Deep-link preempts into preservedDraft.
    storeA.getState().dispatch({
      type: 'syncContext',
      context: {
        deepLinkEventID: 'evt-rec',
        deepLinkRecurrenceID: '2027-03-16T10:00:00Z',
      },
    });
    expect(storeA.getState().session.active.kind).toBe('idle');
    expect(storeA.getState().session.preservedDraft?.kind).toBe('editor');

    // Clicking Edit on that SAME target resumes preservedDraft directly (no replacePrompt, scope preserved).
    const resumeIntents = storeA.getState().dispatch({
      type: 'openEdit',
      event: recurringEvent,
      snapshot: makeSnapshot({ ...recurringSnap, etag: 'etag-newer' }),
    });
    expect(resumeIntents).toContainEqual({ kind: 'clearEventSearchParam' });
    expect(storeA.getState().session.replacePrompt).toBeNull();
    expect(storeA.getState().session.preservedDraft).toBeNull();

    const active = storeA.getState().session.active;
    expect(active.kind).toBe('editor');
    if (active.kind === 'editor') {
      expect(active.variant).toBe('edit');
      expect(active.scope).toBe('following');
      expect(active.snapshot?.etag).toBe('etag-old');
      expect(active.dirtyBaseline.summary).toBe('Weekly standup');
      expect(active.fields.summary).toBe('Weekly standup (moved room)');
      expect(active.fields.location).toBe('Room 9');
    }

    // Submitting emits patchEvent with the preserved scope and snapshot ETag.
    const patchIntents = storeA.getState().dispatch({ type: 'submit' });
    expect(patchIntents).toEqual([
      {
        kind: 'patchEvent',
        opID: 1,
        eventID: 'evt-rec',
        etag: 'etag-old',
        scope: 'following',
        recurrenceID: '2027-03-16T10:00:00Z',
        body: { summary: 'Weekly standup (moved room)', location: 'Room 9' },
      },
    ]);

    // Server responds with 412 stale-ETag conflict: unsaved edits stay intact and refetchEvent is emitted.
    const conflictIntents = storeA.getState().dispatch({
      type: 'settleMutation',
      settlement: {
        opID: 1,
        ok: false,
        status: 412,
        code: 'precondition_failed',
        message: 'This event changed elsewhere. Review the latest version before saving.',
      },
    });
    expect(conflictIntents).toEqual([
      {
        kind: 'refetchEvent',
        eventID: 'evt-rec',
        recurrenceID: '2027-03-16T10:00:00Z',
      },
    ]);
    const afterConflict = storeA.getState().session.active;
    expect(afterConflict.kind).toBe('editor');
    if (afterConflict.kind === 'editor') {
      expect(afterConflict.conflictStale).toBe(true);
      expect(afterConflict.error).toContain('This event changed elsewhere');
      expect(afterConflict.fields.summary).toBe('Weekly standup (moved room)');
      expect(afterConflict.fields.location).toBe('Room 9');
    }
    expect(storeA.getState().session.focusCue?.target).toBe('error');
    expect(hasCalendarDraftInSlot(slot.getState(), 'user-a')).toBe(true);

    // Fresh snapshot from refetchEvent rebases ETag and baselines while preserving unsaved edits so retry succeeds.
    const rebasedSnap = makeSnapshot({
      ...recurringSnap,
      etag: 'etag-newer',
      summary: 'Weekly standup (remote title)',
      location: 'Room 1',
    });
    storeA.getState().dispatch({ type: 'syncContext', context: { snapshot: rebasedSnap } });
    const rebased = storeA.getState().session.active;
    expect(rebased.kind).toBe('editor');
    if (rebased.kind === 'editor') {
      expect(rebased.conflictStale).toBe(false);
      expect(rebased.snapshot?.etag).toBe('etag-newer');
      expect(rebased.dirtyBaseline.summary).toBe('Weekly standup (remote title)');
      expect(rebased.fields.summary).toBe('Weekly standup (moved room)');
      expect(rebased.fields.location).toBe('Room 9');
    }

    const retryPatch = storeA.getState().dispatch({ type: 'submit' });
    expect(retryPatch).toEqual([
      {
        kind: 'patchEvent',
        opID: 2,
        eventID: 'evt-rec',
        etag: 'etag-newer',
        scope: 'following',
        recurrenceID: '2027-03-16T10:00:00Z',
        body: { summary: 'Weekly standup (moved room)', location: 'Room 9' },
      },
    ]);
    storeA.getState().dispatch({ type: 'settleMutation', settlement: { opID: 2, ok: true } });
    expect(storeA.getState().session.active.kind).toBe('idle');
    expect(hasCalendarDraftInSlot(slot.getState(), 'user-a')).toBe(false);
  });

  it('handles quickCreate clickAway (untitled drop, shell nav preserve, invalid input guard), quickEdit same-target resume, and cancelReplaceDraft resumePreserved', () => {
    const { storeA } = makeHarness();

    // Untitled clickAway drops to idle and restores Calendar focus.
    storeA.getState().dispatch({ type: 'openQuickCreate', draft: makeQuickDraft() });
    const dropIntents = storeA.getState().dispatch({ type: 'clickAway' });
    expect(dropIntents).toEqual([{ kind: 'restoreCalendarFocus' }]);
    expect(storeA.getState().session.active.kind).toBe('idle');

    // Shell navigation clickAway preserves a titled quickCreate draft.
    storeA.getState().dispatch({ type: 'openQuickCreate', draft: makeQuickDraft() });
    storeA.getState().dispatch({ type: 'updateQuickField', patch: { summary: 'Dentist' } });
    expect(storeA.getState().dispatch({ type: 'clickAway', isShellNavigation: true })).toEqual([]);
    expect(storeA.getState().session.active.kind).toBe('quickForm');

    // Unparsed TimeCombobox input blocks clickAway auto-save and focuses start-time.
    storeA.getState().dispatch({ type: 'setTimeInputValidity', field: 'start', valid: false });
    expect(storeA.getState().dispatch({ type: 'clickAway' })).toEqual([]);
    expect(storeA.getState().session.active.kind).toBe('quickForm');
    expect(storeA.getState().session.focusCue?.target).toBe('start-time');

    // Valid clickAway commits optimisticQuickCreate.
    storeA.getState().dispatch({ type: 'setTimeInputValidity', field: 'start', valid: true });
    const saveIntents = storeA.getState().dispatch({ type: 'clickAway' });
    expect(saveIntents[0]?.kind).toBe('optimisticQuickCreate');
    expect(storeA.getState().session.active.kind).toBe('idle');

    // Same-target quickEdit resume after deep-link preemption + cancelReplaceDraft resumePreserved.
    const eventA = makeEvent({ id: 'evt-a', etag: 'etag-a', summary: 'Coffee' });
    const snapA = makeSnapshot({ id: 'evt-a', etag: 'etag-a', summary: 'Coffee' });
    const eventB = makeEvent({ id: 'evt-b', etag: 'etag-b', summary: 'Lunch' });
    const snapB = makeSnapshot({ id: 'evt-b', etag: 'etag-b', summary: 'Lunch' });

    storeA.getState().dispatch({ type: 'openEdit', event: eventA, snapshot: snapA });
    expect(storeA.getState().session.active.kind).toBe('quickForm');
    storeA.getState().dispatch({ type: 'updateQuickField', patch: { summary: 'Coffee updated' } });

    // Preempt with deep link to Event B.
    storeA.getState().dispatch({ type: 'syncContext', context: { deepLinkEventID: 'evt-b' } });
    expect(storeA.getState().session.active.kind).toBe('idle');
    expect(storeA.getState().session.preservedDraft?.kind).toBe('quickForm');

    // Clicking Edit on Event B opens replacePrompt; choosing Resume draft cancels prompt and resumes Event A.
    storeA.getState().dispatch({ type: 'openEdit', event: eventB, snapshot: snapB });
    expect(storeA.getState().session.replacePrompt?.kind).toBe('edit');
    const resumeFromCancel = storeA
      .getState()
      .dispatch({ type: 'cancelReplaceDraft', resumePreserved: true });
    expect(resumeFromCancel).toContainEqual({ kind: 'clearEventSearchParam' });
    expect(storeA.getState().session.replacePrompt).toBeNull();
    const resumedQuick = storeA.getState().session.active;
    expect(resumedQuick.kind).toBe('quickForm');
    if (resumedQuick.kind === 'quickForm') {
      expect(resumedQuick.variant).toBe('edit');
      expect(resumedQuick.draft.summary).toBe('Coffee updated');
    }
  });

  it('preserves editor duration across temporary start clear, opens multi-day events in full editor, and preserves hidden self attendees on PATCH', () => {
    const { storeA } = makeHarness();

    // 1. Editor duration preservation across temporary Start clear.
    storeA.getState().dispatch({
      type: 'openNew',
      createTime: { start: '2027-03-16T10:00:00', end: '2027-03-16T11:30:00' },
    });
    storeA.getState().dispatch({ type: 'setEditorStart', start: '' });
    storeA.getState().dispatch({ type: 'setEditorStart', start: '2027-03-16T14:00:00' });
    let active = storeA.getState().session.active;
    expect(active.kind).toBe('editor');
    if (active.kind === 'editor') {
      expect(active.fields.start).toBe('2027-03-16T14:00:00');
      expect(active.fields.end).toBe('2027-03-16T15:30:00');
    }
    storeA.getState().dispatch({ type: 'dismiss' });

    // 2. Multi-day event skips quickEdit and opens full editor, preserving hidden self ATTENDEE on PATCH.
    const multiDay = makeEvent({
      id: 'evt-multi',
      etag: 'etag-multi',
      summary: 'Offsite',
      start: '2027-03-16T10:00:00Z',
      end: '2027-03-18T17:00:00Z',
    });
    const multiSnap = makeSnapshot({
      id: 'evt-multi',
      etag: 'etag-multi',
      summary: 'Offsite',
      start: '2027-03-16T10:00:00Z',
      end: '2027-03-18T17:00:00Z',
      wall_start: '2027-03-16T10:00:00',
      wall_end: '2027-03-18T17:00:00',
      attendees: ['self@example.test', 'guest@example.org'],
      attendee_statuses: [
        { email: 'self@example.test', is_self: true, status: 'accepted' },
        { email: 'guest@example.org', is_self: false, status: 'needs_action' },
      ],
    });
    storeA.getState().dispatch({ type: 'openEdit', event: multiDay, snapshot: multiSnap });
    active = storeA.getState().session.active;
    expect(active.kind).toBe('editor');
    if (active.kind === 'editor') {
      expect(active.variant).toBe('edit');
      expect(active.expanded).toBe(true);
      expect(active.fields.attendees).toEqual(['guest@example.org']);
      expect(active.fields.hiddenSelfAttendees).toEqual(['self@example.test']);
    }

    // Removing the external guest preserves the hidden self ATTENDEE line in the PATCH payload.
    // With no outbound SMTP Mail Account (`senders: []`), saves quietly without opening invite.
    storeA.getState().dispatch({ type: 'syncContext', context: { senders: [] } });
    storeA.getState().dispatch({ type: 'updateEditorField', patch: { attendees: [] } });
    const intents = storeA.getState().dispatch({ type: 'submit' });
    expect(intents).toEqual([
      {
        kind: 'patchEvent',
        opID: 1,
        eventID: 'evt-multi',
        etag: 'etag-multi',
        body: { attendees: ['self@example.test'] },
      },
    ]);
  });

  it('protects active and preserved drafts against openQuickCreate, guards dismiss/submit under replacePrompt, and closes deep links cleanly', () => {
    const { slot, storeA } = makeHarness();

    // 1. openQuickCreate is ignored while an editor or quickEdit is active.
    storeA.getState().dispatch({ type: 'openNew' });
    storeA
      .getState()
      .dispatch({ type: 'updateEditorField', patch: { summary: 'Important draft' } });
    storeA.getState().dispatch({ type: 'openQuickCreate', draft: makeQuickDraft() });
    expect(storeA.getState().session.active.kind).toBe('editor');
    expect(hasCalendarDraftInSlot(slot.getState(), 'user-a')).toBe(true);

    // 2. While replacePrompt is open, submit is ignored and dismiss cancels only the prompt.
    storeA.getState().dispatch({ type: 'openNew', seed: { title: 'Mail seed' } });
    expect(storeA.getState().session.replacePrompt?.kind).toBe('new');
    expect(storeA.getState().dispatch({ type: 'submit' })).toEqual([]);
    expect(storeA.getState().session.pendingOp).toBeNull();
    expect(storeA.getState().session.replacePrompt?.kind).toBe('new');

    expect(storeA.getState().dispatch({ type: 'dismiss' })).toEqual([]);
    expect(storeA.getState().session.replacePrompt).toBeNull();
    expect(storeA.getState().session.active.kind).toBe('editor');

    // 3. When a preserved draft exists under a deep link, openQuickCreate opens replacePrompt instead of clobbering it.
    storeA.getState().dispatch({ type: 'syncContext', context: { deepLinkEventID: 'evt-link' } });
    expect(storeA.getState().session.active.kind).toBe('idle');
    expect(storeA.getState().session.preservedDraft?.kind).toBe('editor');

    storeA.getState().dispatch({ type: 'openQuickCreate', draft: makeQuickDraft() });
    expect(storeA.getState().session.replacePrompt?.kind).toBe('quickCreate');
    expect(storeA.getState().session.preservedDraft?.kind).toBe('editor');

    // Confirming replacePrompt clears the deep link and opens quickCreate.
    const confirmIntents = storeA.getState().dispatch({ type: 'confirmReplaceDraft' });
    expect(confirmIntents).toContainEqual({ kind: 'clearEventSearchParam' });
    expect(storeA.getState().session.active.kind).toBe('quickForm');
    expect(storeA.getState().session.preservedDraft).toBeNull();

    // 4. Saving a quickCreate on a non-visible day emits navigateToDate.
    storeA
      .getState()
      .dispatch({ type: 'updateQuickField', patch: { summary: 'Future trip', day: '2027-04-20' } });
    const navIntents = storeA.getState().dispatch({ type: 'submit' });
    expect(navIntents).toContainEqual({ kind: 'navigateToDate', date: '2027-04-20' });

    // 5. No-change save over an active deep link emits clearEventSearchParam and restoreCalendarFocus.
    const event = makeEvent({ id: 'evt-clean', etag: 'etag-clean', summary: 'Clean' });
    const snap = makeSnapshot({ id: 'evt-clean', etag: 'etag-clean', summary: 'Clean' });
    storeA.getState().dispatch({ type: 'syncContext', context: { deepLinkEventID: 'evt-clean' } });
    storeA.getState().dispatch({ type: 'openEdit', event, snapshot: snap });
    const noopSaveIntents = storeA.getState().dispatch({ type: 'submit' });
    expect(noopSaveIntents).toEqual([
      { kind: 'clearEventSearchParam' },
      { kind: 'restoreCalendarFocus' },
    ]);
    expect(storeA.getState().session.active.kind).toBe('idle');
  });

  it('preserves 412 failure after unmountView, rebases deleted Calendar on resume, avoids closing unrelated deep links, and validates missing Calendar', () => {
    const { storeA } = makeHarness({
      context: { preferencesSettled: false, defaultCalendarID: undefined },
    });

    // 1. Late defaultCalendarID settlement works even after quickCreate -> More options if user didn't pick a Calendar.
    storeA.getState().dispatch({ type: 'openQuickCreate', draft: makeQuickDraft() });
    storeA.getState().dispatch({ type: 'updateQuickField', patch: { summary: 'Expanded draft' } });
    storeA.getState().dispatch({ type: 'expandToFullEditor' });
    storeA.getState().dispatch({
      type: 'syncContext',
      context: { preferencesSettled: true, defaultCalendarID: 'cal-2' },
    });
    const expanded = storeA.getState().session.active;
    expect(expanded.kind).toBe('editor');
    if (expanded.kind === 'editor') {
      expect(expanded.fields.calendar_id).toBe('cal-2');
      expect(expanded.dirtyBaseline.calendar_id).toBe('cal-2');
      expect(expanded.phoneBackBaseline.calendar_id).toBe('cal-2');
    }

    // 2. Resuming a draft whose Calendar was deleted immediately syncs to a valid writable Calendar.
    storeA.getState().dispatch({ type: 'unmountView' });
    storeA.getState().dispatch({
      type: 'mountView',
      context: { calendars: [CAL_PRIMARY, CAL_EXTRA], defaultCalendarID: 'cal-1' },
    });
    const resumed = storeA.getState().session.active;
    expect(resumed.kind).toBe('editor');
    if (resumed.kind === 'editor') {
      expect(resumed.fields.calendar_id).toBe('cal-1');
    }

    // 3. Missing calendar produces an error message and focuses calendar.
    storeA.getState().dispatch({ type: 'updateEditorField', patch: { calendar_id: '' } });
    expect(storeA.getState().dispatch({ type: 'submit' })).toEqual([]);
    const missingCal = storeA.getState().session.active;
    if (missingCal.kind === 'editor') {
      expect(missingCal.error).toBe('Choose a calendar.');
    }
    expect(storeA.getState().session.focusCue?.target).toBe('calendar');
    storeA.getState().dispatch({ type: 'dismiss' });

    // 4. A 412 failure settling after unmountView stores error/conflictStale on preservedDraft and emits refetchEvent.
    const evt = makeEvent({ id: 'evt-away', etag: 'etag-away-1', summary: 'Away edit' });
    const snap = makeSnapshot({ id: 'evt-away', etag: 'etag-away-1', summary: 'Away edit' });
    storeA.getState().dispatch({ type: 'openEdit', event: evt, snapshot: snap });
    storeA.getState().dispatch({ type: 'updateQuickField', patch: { summary: 'Away edit v2' } });
    const submitIntents = storeA.getState().dispatch({ type: 'submit' });
    const opID = submitIntents[0]!.kind === 'patchEvent' ? submitIntents[0]!.opID : -1;
    expect(opID).toBeGreaterThan(0);

    // User switches away before server responds.
    storeA.getState().dispatch({ type: 'unmountView' });
    expect(storeA.getState().session.active.kind).toBe('idle');
    expect(storeA.getState().session.preservedDraft?.kind).toBe('quickForm');
    expect(storeA.getState().session.pendingOp?.opID).toBe(opID);

    // Server settles with 412 while unmounted -> emits refetchEvent + error toast and attaches error + conflictStale to preservedDraft.
    const awayFail = storeA.getState().dispatch({
      type: 'settleMutation',
      settlement: { opID, ok: false, status: 412, message: 'Changed remotely' },
    });
    expect(awayFail).toEqual([
      { kind: 'refetchEvent', eventID: 'evt-away' },
      { kind: 'showToast', message: 'Changed remotely', tone: 'error' },
    ]);
    expect(storeA.getState().session.pendingOp).toBeNull();
    expect(storeA.getState().session.preservedDraft?.error).toBe('Changed remotely');
    expect(storeA.getState().session.preservedDraft?.conflictStale).toBe(true);

    // Returning to Calendar shows the error, and syncing the fresh snapshot rebases so retry succeeds.
    storeA.getState().dispatch({ type: 'mountView' });
    const returned = storeA.getState().session.active;
    expect(returned.kind).toBe('quickForm');
    if (returned.kind === 'quickForm') {
      expect(returned.error).toBe('Changed remotely');
      expect(returned.conflictStale).toBe(true);
    }
    storeA.getState().dispatch({
      type: 'syncContext',
      context: { snapshot: makeSnapshot({ ...snap, etag: 'etag-away-2' }) },
    });
    const retryIntents = storeA.getState().dispatch({ type: 'submit' });
    expect(retryIntents).toEqual([
      {
        kind: 'patchEvent',
        opID: opID + 1,
        eventID: 'evt-away',
        etag: 'etag-away-2',
        body: { summary: 'Away edit v2' },
      },
    ]);

    // 5. If an unrelated deep link opens while a save is in flight, settling the save does NOT close the new deep link.
    storeA.getState().dispatch({ type: 'syncContext', context: { deepLinkEventID: 'evt-other' } });
    const settleIntents = storeA.getState().dispatch({
      type: 'settleMutation',
      settlement: { opID: opID + 1, ok: true },
    });
    expect(settleIntents).not.toContainEqual({ kind: 'clearEventSearchParam' });
  });
});

describe('details mode, Move to Calendar, canStartEventAction, and detailsStatus-gated Delete', () => {
  const CAL_READONLY: CalendarResource = {
    id: 'cal-ro',
    name: 'Holidays (.ics)',
    color: '#6b7280',
    hidden: false,
    read_only: true,
    sync_connection_id: undefined,
  } as CalendarResource;

  it('moves non-recurring and recurring events to another writable Calendar via awaited patchEvent without wiping an unrelated preservedDraft', () => {
    const { storeA } = makeHarness({
      context: { calendars: [CAL_PRIMARY, CAL_WORK, CAL_READONLY] },
    });

    // Hold a dirty preserved draft on Event A while deep-linking into Event B.
    const eventA = makeEvent({ id: 'evt-a', etag: 'etag-a', summary: 'Draft A' });
    const snapA = makeSnapshot({ id: 'evt-a', etag: 'etag-a', summary: 'Draft A' });
    storeA.getState().dispatch({ type: 'openEdit', event: eventA, snapshot: snapA });
    storeA.getState().dispatch({ type: 'updateQuickField', patch: { summary: 'Draft A unsaved' } });
    storeA.getState().dispatch({ type: 'syncContext', context: { deepLinkEventID: 'evt-b' } });
    expect(storeA.getState().session.preservedDraft?.kind).toBe('quickForm');

    const eventB = makeEvent({
      id: 'evt-b',
      etag: 'etag-b',
      calendar_id: 'cal-1',
      summary: 'Solo Event B',
    });
    const snapB = makeSnapshot({
      id: 'evt-b',
      etag: 'etag-b',
      calendar_id: 'cal-1',
      summary: 'Solo Event B',
    });
    storeA.getState().dispatch({ type: 'openEvent', event: eventB, snapshot: snapB });
    expect(storeA.getState().session.active.kind).toBe('details');
    expect(storeA.getState().session.focusCue?.target).toBe('heading');

    // Moving to same calendar or read-only calendar is rejected.
    expect(storeA.getState().dispatch({ type: 'moveToCalendar', calendarID: 'cal-1' })).toEqual([]);
    expect(storeA.getState().dispatch({ type: 'moveToCalendar', calendarID: 'cal-ro' })).toEqual(
      [],
    );

    // Move to writable CAL_WORK emits awaited patchEvent (no scope for non-recurring).
    const moveIntents = storeA.getState().dispatch({ type: 'moveToCalendar', calendarID: 'cal-2' });
    expect(moveIntents).toEqual([
      {
        kind: 'patchEvent',
        opID: 1,
        eventID: 'evt-b',
        etag: 'etag-b',
        body: { calendar_id: 'cal-2' },
      },
    ]);
    expect(storeA.getState().session.pendingOp?.kind).toBe('patchEvent');

    // Stale opID settlement is dropped while pending.
    storeA.getState().dispatch({
      type: 'settleMutation',
      settlement: { opID: 99, ok: true },
    });
    expect(storeA.getState().session.pendingOp?.opID).toBe(1);

    // Failure keeps details open with error + focusCue('error') and emits refetchEvent on 412.
    const failIntents = storeA.getState().dispatch({
      type: 'settleMutation',
      settlement: { opID: 1, ok: false, status: 412, message: 'Event changed elsewhere' },
    });
    expect(failIntents).toEqual([{ kind: 'refetchEvent', eventID: 'evt-b' }]);
    const failedDetails = storeA.getState().session.active;
    expect(failedDetails.kind).toBe('details');
    if (failedDetails.kind === 'details') {
      expect(failedDetails.error).toBe('Event changed elsewhere');
      expect(failedDetails.conflictStale).toBe(true);
    }
    expect(storeA.getState().session.focusCue?.target).toBe('error');

    // Syncing fresh snapshot rebases ETag; retrying Move succeeds without wiping Draft A.
    storeA.getState().dispatch({
      type: 'syncContext',
      context: { snapshot: makeSnapshot({ ...snapB, etag: 'etag-b-2' }), detailsStatus: 'ready' },
    });
    const retryMove = storeA.getState().dispatch({ type: 'moveToCalendar', calendarID: 'cal-2' });
    expect(retryMove).toEqual([
      {
        kind: 'patchEvent',
        opID: 2,
        eventID: 'evt-b',
        etag: 'etag-b-2',
        body: { calendar_id: 'cal-2' },
      },
    ]);
    const okIntents = storeA.getState().dispatch({
      type: 'settleMutation',
      settlement: { opID: 2, ok: true, event: makeSnapshot({ ...snapB, calendar_id: 'cal-2' }) },
    });
    expect(okIntents).toContainEqual({ kind: 'clearEventSearchParam' });
    expect(storeA.getState().session.active.kind).toBe('idle');
    // Unrelated preservedDraft for Event A MUST survive Move to Calendar on Event B!
    const preservedAfterMove = storeA.getState().session.preservedDraft;
    expect(preservedAfterMove?.kind).toBe('quickForm');
    if (preservedAfterMove?.kind === 'quickForm') {
      expect(preservedAfterMove.draft.summary).toBe('Draft A unsaved');
    }

    // Clearing the deep link auto-resumes Draft A.
    storeA.getState().dispatch({ type: 'syncContext', context: { deepLinkEventID: null } });
    expect(storeA.getState().session.active.kind).toBe('quickForm');
    storeA.getState().dispatch({ type: 'dismiss' });

    // Recurring event Move to Calendar uses scope: 'series'.
    const recEvent = makeEvent({
      id: 'evt-rec',
      etag: 'etag-rec',
      calendar_id: 'cal-1',
      recurring: true,
      recurrence_id: '2027-03-16T10:00:00Z',
    });
    const recSnap = makeSnapshot({
      id: 'evt-rec',
      etag: 'etag-rec',
      calendar_id: 'cal-1',
      recurring: true,
      recurrence: { frequency: 'weekly' },
    });
    storeA.getState().dispatch({ type: 'openEvent', event: recEvent, snapshot: recSnap });
    const recMove = storeA.getState().dispatch({ type: 'moveToCalendar', calendarID: 'cal-2' });
    expect(recMove).toEqual([
      {
        kind: 'patchEvent',
        opID: 3,
        eventID: 'evt-rec',
        etag: 'etag-rec',
        body: { calendar_id: 'cal-2' },
        scope: 'series',
      },
    ]);
  });

  it('enforces canStartEventAction for read-only calendars and missing writable calendars', () => {
    const { storeA } = makeHarness({
      context: { calendars: [CAL_PRIMARY, CAL_READONLY], defaultCalendarID: 'cal-1' },
    });
    const roEvent = makeEvent({
      id: 'evt-ro',
      etag: 'etag-ro',
      calendar_id: 'cal-ro',
      summary: 'National Holiday',
    });
    const roSnap = makeSnapshot({
      id: 'evt-ro',
      etag: 'etag-ro',
      calendar_id: 'cal-ro',
      summary: 'National Holiday',
    });

    storeA.getState().dispatch({ type: 'openEvent', event: roEvent, snapshot: roSnap });
    expect(storeA.getState().session.active.kind).toBe('details');

    // Read-only blocks edit, delete, Delete key, and moveToCalendar.
    expect(storeA.getState().dispatch({ type: 'startDetailsAction', action: 'edit' })).toEqual([]);
    expect(storeA.getState().session.active.kind).toBe('details');
    expect(storeA.getState().dispatch({ type: 'startDetailsAction', action: 'delete' })).toEqual(
      [],
    );
    expect(storeA.getState().session.active.kind).toBe('details');
    expect(storeA.getState().dispatch({ type: 'pressDeleteKey' })).toEqual([]);
    expect(storeA.getState().session.active.kind).toBe('details');
    expect(storeA.getState().dispatch({ type: 'moveToCalendar', calendarID: 'cal-1' })).toEqual([]);

    // Read-only STILL allows duplicate when a writable calendar exists.
    storeA.getState().dispatch({ type: 'startDetailsAction', action: 'duplicate' });
    expect(storeA.getState().session.active.kind).toBe('duplicate');
    storeA.getState().dispatch({ type: 'dismiss' });

    // With ZERO writable calendars, even duplicate is blocked.
    storeA.getState().dispatch({
      type: 'syncContext',
      context: { calendars: [CAL_READONLY], defaultCalendarID: undefined },
    });
    storeA.getState().dispatch({ type: 'openEvent', event: roEvent, snapshot: roSnap });
    storeA.getState().dispatch({ type: 'startDetailsAction', action: 'duplicate' });
    expect(storeA.getState().session.active.kind).toBe('details');
  });

  it('gates startAction === delete and queued Delete/Backspace presses on detailsStatus === ready (waiting through refetchOnMount)', () => {
    const { storeA } = makeHarness();

    // 1. Direct startAction === 'delete' with cached snapshot during refetchOnMount ('refetching') waits for fresh data.
    const event = makeEvent({ id: 'evt-del-gate', etag: 'etag-1', summary: 'Gate test' });
    const cachedSolo = makeSnapshot({
      id: 'evt-del-gate',
      etag: 'etag-1',
      summary: 'Gate test',
      following_task_count: 0,
    });
    const openIntents = storeA.getState().dispatch({
      type: 'openEvent',
      event,
      snapshot: cachedSolo,
      startAction: 'delete',
      detailsStatus: 'refetching',
    });
    expect(openIntents).toEqual([]);
    expect(storeA.getState().session.active.kind).toBe('details');

    // Fresh refetch arrives discovering 2 following tasks -> opens delete confirmation instead of immediate Trash!
    const freshWithTasks = makeSnapshot({
      ...cachedSolo,
      following_task_count: 2,
    });
    const readyIntents = storeA.getState().dispatch({
      type: 'syncContext',
      context: { detailsStatus: 'ready', snapshot: freshWithTasks },
    });
    expect(readyIntents).toEqual([]);
    const delActive = storeA.getState().session.active;
    expect(delActive.kind).toBe('delete');
    if (delActive.kind === 'delete') {
      expect(delActive.startAction).toBe('delete');
      expect(delActive.snapshot.following_task_count).toBe(2);
    }
    expect(storeA.getState().session.focusCue?.target).toBe('cancel-button');
    storeA.getState().dispatch({ type: 'dismiss' });

    // 2. Queued Delete/Backspace pressed while details are loading/refetching waits for detailsStatus === 'ready'.
    const soloEvent = makeEvent({ id: 'evt-queued', etag: 'etag-q', summary: 'Queued solo' });
    storeA.getState().dispatch({
      type: 'openEvent',
      event: soloEvent,
      detailsStatus: 'loading',
    });
    expect(storeA.getState().dispatch({ type: 'pressDeleteKey' })).toEqual([]);
    const queuedDetails = storeA.getState().session.active;
    expect(queuedDetails.kind).toBe('details');
    if (queuedDetails.kind === 'details') {
      expect(queuedDetails.deleteQueued).toBe(true);
    }

    // Intermediate refetching with cached snapshot still holds the queued delete.
    const cachedSolo2 = makeSnapshot({ id: 'evt-queued', etag: 'etag-q', summary: 'Queued solo' });
    expect(
      storeA.getState().dispatch({
        type: 'syncContext',
        context: { detailsStatus: 'refetching', snapshot: cachedSolo2 },
      }),
    ).toEqual([]);
    expect(storeA.getState().session.active.kind).toBe('details');

    // Ready status arrives -> immediately dispatches solo scheduleDelete fire-and-close!
    const fireIntents = storeA.getState().dispatch({
      type: 'syncContext',
      context: { detailsStatus: 'ready', snapshot: cachedSolo2 },
    });
    expect(fireIntents).toEqual([
      {
        kind: 'scheduleDelete',
        item: { id: 'evt-queued', etag: 'etag-q', title: 'Queued solo' },
      },
      { kind: 'restoreCalendarFocus' },
    ]);
    expect(storeA.getState().session.active.kind).toBe('idle');
    expect(storeA.getState().session.pendingOp).toBeNull();
  });
});

describe('editScope mode: 3-way recurrence scope, seriesLocked, and recurring grid drags', () => {
  it('routes recurring Edit through 3-way editScope (occurrence/following/series), returns to details on dismiss, and resumes same-target preservedDraft without re-prompting', () => {
    const { storeA } = makeHarness();
    const recEvent = makeEvent({
      id: 'evt-rec-edit',
      etag: 'etag-rec-1',
      summary: 'Weekly sync',
      recurring: true,
      recurrence_id: '2027-03-16T10:00:00Z',
    });
    const recSnap = makeSnapshot({
      id: 'evt-rec-edit',
      etag: 'etag-rec-1',
      summary: 'Weekly sync',
      recurring: true,
      recurrence: { frequency: 'weekly' },
    });

    storeA.getState().dispatch({ type: 'openEvent', event: recEvent, snapshot: recSnap });
    storeA.getState().dispatch({ type: 'startDetailsAction', action: 'edit' });
    let active = storeA.getState().session.active;
    expect(active.kind).toBe('editScope');
    if (active.kind === 'editScope') {
      expect(active.scope).toBe('occurrence');
      expect(active.seriesLocked).toBe(false);
    }
    expect(storeA.getState().session.focusCue?.target).toBe('heading');

    // Dismissing details-opened editScope returns to details focusing edit-button.
    storeA.getState().dispatch({ type: 'dismiss', reason: 'cancel' });
    expect(storeA.getState().session.active.kind).toBe('details');
    expect(storeA.getState().session.focusCue?.target).toBe('edit-button');

    // Re-enter editScope, select 'following', and submit -> opens full editor with scope 'following'.
    storeA.getState().dispatch({ type: 'startDetailsAction', action: 'edit' });
    storeA.getState().dispatch({ type: 'setEditScope', scope: 'following' });
    storeA.getState().dispatch({ type: 'submit' });
    active = storeA.getState().session.active;
    expect(active.kind).toBe('editor');
    if (active.kind === 'editor') {
      expect(active.scope).toBe('following');
      expect(active.variant).toBe('edit');
    }

    // Dirty the draft, preempt with deep link to SAME recurring target, openEvent -> Edit resumes directly without editScope!
    storeA.getState().dispatch({ type: 'updateEditorField', patch: { summary: 'Weekly sync v2' } });
    storeA.getState().dispatch({
      type: 'syncContext',
      context: { deepLinkEventID: 'evt-rec-edit', deepLinkRecurrenceID: '2027-03-16T10:00:00Z' },
    });
    storeA.getState().dispatch({ type: 'openEvent', event: recEvent, snapshot: recSnap });
    expect(storeA.getState().session.active.kind).toBe('details');
    const resumeIntents = storeA
      .getState()
      .dispatch({ type: 'startDetailsAction', action: 'edit' });
    expect(resumeIntents).toContainEqual({ kind: 'clearEventSearchParam' });
    active = storeA.getState().session.active;
    expect(active.kind).toBe('editor');
    if (active.kind === 'editor') {
      expect(active.scope).toBe('following');
      expect(active.fields.summary).toBe('Weekly sync v2');
    }

    // Preempt with a DIFFERENT recurring event B -> Edit opens replacePrompt; confirming enters editScope for B!
    const recEventB = makeEvent({
      id: 'evt-rec-b',
      etag: 'etag-rec-b',
      summary: 'Monthly review',
      recurring: true,
      recurrence_id: '2027-03-20T14:00:00Z',
    });
    const recSnapB = makeSnapshot({
      id: 'evt-rec-b',
      etag: 'etag-rec-b',
      summary: 'Monthly review',
      recurring: true,
      recurrence: { frequency: 'monthly' },
    });
    storeA.getState().dispatch({
      type: 'syncContext',
      context: { deepLinkEventID: 'evt-rec-b', deepLinkRecurrenceID: '2027-03-20T14:00:00Z' },
    });
    storeA.getState().dispatch({ type: 'openEvent', event: recEventB, snapshot: recSnapB });
    storeA.getState().dispatch({ type: 'startDetailsAction', action: 'edit' });
    expect(storeA.getState().session.active.kind).toBe('details');
    expect(storeA.getState().session.replacePrompt?.kind).toBe('edit');

    storeA.getState().dispatch({ type: 'confirmReplaceDraft' });
    expect(storeA.getState().session.preservedDraft).toBeNull();
    const replacedActive = storeA.getState().session.active;
    expect(replacedActive.kind).toBe('editScope');
    if (replacedActive.kind === 'editScope') {
      expect(replacedActive.selection.id).toBe('evt-rec-b');
    }
  });

  it('enforces seriesLocked on recurring grid drags (fixed weekdays newDay or missing/advanced recurrence), emits commitGridTimeChange, and closes to idle on dismiss', () => {
    const { storeA } = makeHarness();
    const recEvent = makeEvent({
      id: 'evt-drag',
      etag: 'etag-drag-1',
      summary: 'MWF Standup',
      recurring: true,
      recurrence_id: '2027-03-16T10:00:00Z',
    });
    const weekdaySnap = makeSnapshot({
      id: 'evt-drag',
      etag: 'etag-drag-1',
      summary: 'MWF Standup',
      recurring: true,
      recurrence: { frequency: 'weekly', weekdays: ['MO', 'WE', 'FR'] },
    });

    // 1. Move to a different day on a fixed-weekday series locks 'series' scope.
    storeA.getState().dispatch({
      type: 'openGridTimeChange',
      event: recEvent,
      snapshot: weekdaySnap,
      timeChange: { kind: 'move', start: '2027-03-17T11:00:00', newDay: true },
    });
    let active = storeA.getState().session.active;
    expect(active.kind).toBe('editScope');
    if (active.kind === 'editScope') {
      expect(active.seriesLocked).toBe(true);
      expect(active.scope).toBe('occurrence');
    }

    // Attempting to select 'series' while seriesLocked is ignored.
    storeA.getState().dispatch({ type: 'setEditScope', scope: 'series' });
    active = storeA.getState().session.active;
    if (active.kind === 'editScope') {
      expect(active.scope).toBe('occurrence');
    }

    // Selecting 'following' is allowed and submits commitGridTimeChange.
    storeA.getState().dispatch({ type: 'setEditScope', scope: 'following' });
    const dragIntents = storeA.getState().dispatch({ type: 'submit' });
    expect(dragIntents).toEqual([
      {
        kind: 'commitGridTimeChange',
        opID: 1,
        selection: recEvent,
        snapshot: weekdaySnap,
        timeChange: { kind: 'move', start: '2027-03-17T11:00:00', newDay: true },
        scope: 'following',
      },
    ]);
    expect(storeA.getState().session.pendingOp?.kind).toBe('commitGridTimeChange');

    // New grid drags are ignored while another mode or pendingOp is active.
    expect(
      storeA.getState().dispatch({
        type: 'openGridTimeChange',
        event: recEvent,
        snapshot: weekdaySnap,
        timeChange: { kind: 'resize', end: '2027-03-16T12:00:00' },
      }),
    ).toEqual([]);

    storeA.getState().dispatch({ type: 'settleMutation', settlement: { opID: 1, ok: true } });
    expect(storeA.getState().session.active.kind).toBe('idle');

    // 2. Late snapshot arrival with advanced/opaque recurrence (no editable `recurrence`) locks 'series' and clamps scope back to 'occurrence'.
    storeA.getState().dispatch({
      type: 'openGridTimeChange',
      event: recEvent,
      timeChange: { kind: 'resize', end: '2027-03-16T11:30:00' },
    });
    storeA.getState().dispatch({ type: 'setEditScope', scope: 'series' });
    const unlockedScope = storeA.getState().session.active;
    expect(unlockedScope.kind === 'editScope' && unlockedScope.scope).toBe('series');
    const opaqueSnap = makeSnapshot({
      ...weekdaySnap,
      recurrence: undefined,
      recurrence_summary: 'Last weekday of every month',
    });
    storeA.getState().dispatch({
      type: 'syncContext',
      context: { snapshot: opaqueSnap, detailsStatus: 'ready' },
    });
    active = storeA.getState().session.active;
    expect(active.kind).toBe('editScope');
    if (active.kind === 'editScope') {
      expect(active.seriesLocked).toBe(true);
      expect(active.scope).toBe('occurrence');
    }

    // Dismissing timeChange editScope closes directly to idle (never to details).
    const dismissIntents = storeA.getState().dispatch({ type: 'dismiss', reason: 'cancel' });
    expect(dismissIntents).toEqual([{ kind: 'restoreCalendarFocus' }]);
    expect(storeA.getState().session.active.kind).toBe('idle');
  });
});

describe('duplicate mode: read-only default calendar, payload-keyed retryKey, consecutive duplicates, and A/B draft preservation', () => {
  const CAL_ICS_FEED: CalendarResource = {
    id: 'cal-ics',
    name: 'Team Holidays (.ics)',
    color: '#6b7280',
    hidden: false,
    read_only: true,
    sync_connection_id: undefined,
  } as CalendarResource;

  it('defaults read-only/.ics-feed sources to the User writable Default Calendar, reuses retryKey on transient failure, generates fresh key on calendar change, and clears key on success for consecutive duplicates', () => {
    const { storeA } = makeHarness({
      context: {
        calendars: [CAL_PRIMARY, CAL_WORK, CAL_ICS_FEED],
        defaultCalendarID: 'cal-2',
      },
    });

    const feedEvent = makeEvent({
      id: 'evt-ics',
      etag: 'etag-ics',
      calendar_id: 'cal-ics',
      summary: 'Spring Holiday',
    });
    const feedSnap = makeSnapshot({
      id: 'evt-ics',
      etag: 'etag-ics',
      calendar_id: 'cal-ics',
      summary: 'Spring Holiday',
    });

    // Opening duplicate directly on a read-only .ics-feed event defaults to User's writable Default Calendar ('cal-2').
    storeA.getState().dispatch({
      type: 'openEvent',
      event: feedEvent,
      snapshot: feedSnap,
      startAction: 'duplicate',
    });
    let active = storeA.getState().session.active;
    expect(active.kind).toBe('duplicate');
    if (active.kind === 'duplicate') {
      expect(active.calendarID).toBe('cal-2');
      expect(active.readOnly).toBe(true);
    }
    expect(storeA.getState().session.focusCue?.target).toBe('calendar');

    // First submit emits duplicateEvent with retry-key-1.
    const firstSubmit = storeA.getState().dispatch({ type: 'submit' });
    expect(firstSubmit).toEqual([
      {
        kind: 'duplicateEvent',
        opID: 1,
        eventID: 'evt-ics',
        etag: 'etag-ics',
        calendarID: 'cal-2',
        idempotencyKey: 'retry-key-1',
      },
    ]);

    // Transient network failure retains duplicate mode and retry-key-1.
    storeA.getState().dispatch({
      type: 'settleMutation',
      settlement: { opID: 1, ok: false, message: 'Network timeout' },
    });
    expect(storeA.getState().session.active.kind).toBe('duplicate');
    expect(storeA.getState().session.focusCue?.target).toBe('error');

    // Retrying same calendar reuses the exact same idempotencyKey ('retry-key-1').
    const retrySame = storeA.getState().dispatch({ type: 'submit' });
    expect(retrySame).toEqual([
      {
        kind: 'duplicateEvent',
        opID: 2,
        eventID: 'evt-ics',
        etag: 'etag-ics',
        calendarID: 'cal-2',
        idempotencyKey: 'retry-key-1',
      },
    ]);
    storeA.getState().dispatch({
      type: 'settleMutation',
      settlement: { opID: 2, ok: false, message: 'Still offline' },
    });

    // Changing target calendar changes the payload -> generates a fresh idempotencyKey ('retry-key-2').
    storeA.getState().dispatch({ type: 'setDuplicateCalendar', calendarID: 'cal-1' });
    const retryDifferentCal = storeA.getState().dispatch({ type: 'submit' });
    expect(retryDifferentCal).toEqual([
      {
        kind: 'duplicateEvent',
        opID: 3,
        eventID: 'evt-ics',
        etag: 'etag-ics',
        calendarID: 'cal-1',
        idempotencyKey: 'retry-key-2',
      },
    ]);

    // Success clears retryKeys.duplicate and returns to idle.
    storeA.getState().dispatch({
      type: 'settleMutation',
      settlement: {
        opID: 3,
        ok: true,
        event: makeSnapshot({ ...feedSnap, id: 'evt-copy-1', calendar_id: 'cal-1' }),
      },
    });
    expect(storeA.getState().session.active.kind).toBe('idle');
    expect(storeA.getState().session.retryKeys.duplicate).toBeUndefined();

    // A SECOND deliberate duplicate of the exact same Event & Calendar MUST get a fresh key ('retry-key-3'), NOT replay 'retry-key-2'!
    storeA.getState().dispatch({
      type: 'openEvent',
      event: feedEvent,
      snapshot: feedSnap,
      startAction: 'duplicate',
    });
    storeA.getState().dispatch({ type: 'setDuplicateCalendar', calendarID: 'cal-1' });
    const secondDeliberate = storeA.getState().dispatch({ type: 'submit' });
    expect(secondDeliberate).toEqual([
      {
        kind: 'duplicateEvent',
        opID: 4,
        eventID: 'evt-ics',
        etag: 'etag-ics',
        calendarID: 'cal-1',
        idempotencyKey: 'retry-key-3',
      },
    ]);
    storeA.getState().dispatch({
      type: 'settleMutation',
      settlement: { opID: 4, ok: false, message: 'Server busy' },
    });
    expect(storeA.getState().session.retryKeys.duplicate).toBe('retry-key-3');

    // Dismissing duplicate closes to idle and clears retryKeys.duplicate.
    storeA.getState().dispatch({ type: 'dismiss', reason: 'cancel' });
    expect(storeA.getState().session.active.kind).toBe('idle');
    expect(storeA.getState().session.retryKeys.duplicate).toBeUndefined();

    // Writable source defaults to its own calendar (not defaultCalendarID).
    const writableEvent = makeEvent({ id: 'evt-w', etag: 'etag-w', calendar_id: 'cal-1' });
    const writableSnap = makeSnapshot({ id: 'evt-w', etag: 'etag-w', calendar_id: 'cal-1' });
    storeA.getState().dispatch({
      type: 'openEvent',
      event: writableEvent,
      snapshot: writableSnap,
      startAction: 'duplicate',
    });
    active = storeA.getState().session.active;
    expect(active.kind).toBe('duplicate');
    if (active.kind === 'duplicate') {
      expect(active.calendarID).toBe('cal-1');
      expect(active.readOnly).toBe(false);
    }
  });

  it('never wipes an unrelated preservedDraft on Event A when duplicating deep-linked Event B', () => {
    const { storeA } = makeHarness();

    // Create dirty preserved draft on Event A.
    const eventA = makeEvent({ id: 'evt-a', etag: 'etag-a', summary: 'Event A' });
    const snapA = makeSnapshot({ id: 'evt-a', etag: 'etag-a', summary: 'Event A' });
    storeA.getState().dispatch({ type: 'openEdit', event: eventA, snapshot: snapA });
    storeA.getState().dispatch({ type: 'updateQuickField', patch: { summary: 'Event A draft' } });
    storeA.getState().dispatch({ type: 'syncContext', context: { deepLinkEventID: 'evt-b' } });
    expect(storeA.getState().session.preservedDraft?.kind).toBe('quickForm');

    // Open Event B, duplicate it to CAL_WORK, settle ok -> Draft A MUST still be preserved!
    const eventB = makeEvent({ id: 'evt-b', etag: 'etag-b', summary: 'Event B' });
    const snapB = makeSnapshot({ id: 'evt-b', etag: 'etag-b', summary: 'Event B' });
    storeA.getState().dispatch({ type: 'openEvent', event: eventB, snapshot: snapB });
    storeA.getState().dispatch({ type: 'startDetailsAction', action: 'duplicate' });
    storeA.getState().dispatch({ type: 'setDuplicateCalendar', calendarID: 'cal-2' });
    const dupIntents = storeA.getState().dispatch({ type: 'submit' });
    expect(dupIntents[0]?.kind).toBe('duplicateEvent');
    const opID = dupIntents[0]?.kind === 'duplicateEvent' ? dupIntents[0].opID : -1;

    const settleIntents = storeA.getState().dispatch({
      type: 'settleMutation',
      settlement: {
        opID,
        ok: true,
        event: makeSnapshot({ ...snapB, id: 'evt-b-copy', calendar_id: 'cal-2' }),
      },
    });
    expect(settleIntents).toContainEqual({ kind: 'clearEventSearchParam' });
    const preservedAfterDup = storeA.getState().session.preservedDraft;
    expect(preservedAfterDup?.kind).toBe('quickForm');
    if (preservedAfterDup?.kind === 'quickForm') {
      expect(preservedAfterDup.draft.summary).toBe('Event A draft');
    }

    // Clearing the deep link auto-resumes Draft A intact.
    storeA.getState().dispatch({ type: 'syncContext', context: { deepLinkEventID: null } });
    expect(storeA.getState().session.active.kind).toBe('quickForm');
  });
});

describe('delete mode: immediate solo Trash vs confirmation/following-tasks prompts and scope-aware preservedDraft clearing', () => {
  it('distinguishes immediate solo Trash handoffs from confirmation and following-tasks prompts', () => {
    const { storeA } = makeHarness({
      context: { ownEmails: ['me@example.test'] },
    });

    // 1. Synced solo event (self attendee, participation=accepted, organizer=self, has_guests=false) deletes immediately!
    const syncedSolo = makeEvent({
      id: 'evt-synced-solo',
      etag: 'etag-ss',
      summary: 'Synced solo',
    });
    const syncedSoloSnap = makeSnapshot({
      id: 'evt-synced-solo',
      etag: 'etag-ss',
      summary: 'Synced solo',
      has_guests: false,
      participation: 'accepted',
      organizer: 'me@example.test',
      attendees: ['me@example.test'],
      attendee_statuses: [{ email: 'me@example.test', is_self: true, status: 'accepted' }],
    });
    storeA.getState().dispatch({ type: 'openEvent', event: syncedSolo, snapshot: syncedSoloSnap });
    const soloIntents = storeA
      .getState()
      .dispatch({ type: 'startDetailsAction', action: 'delete' });
    expect(soloIntents).toEqual([
      {
        kind: 'scheduleDelete',
        item: { id: 'evt-synced-solo', etag: 'etag-ss', title: 'Synced solo' },
      },
      { kind: 'restoreCalendarFocus' },
    ]);
    expect(storeA.getState().session.active.kind).toBe('idle');
    expect(storeA.getState().session.pendingOp).toBeNull();

    // 2. Already-declined non-recurring Received Invitation (0 following tasks) deletes immediately.
    const declinedInv = makeEvent({
      id: 'evt-declined',
      etag: 'etag-dec',
      summary: 'Declined inv',
    });
    const declinedInvSnap = makeSnapshot({
      id: 'evt-declined',
      etag: 'etag-dec',
      summary: 'Declined inv',
      has_guests: true,
      participation: 'declined',
      organizer: 'ada@example.org',
      attendees: ['me@example.test'],
      attendee_statuses: [{ email: 'me@example.test', is_self: true, status: 'declined' }],
    });
    storeA
      .getState()
      .dispatch({ type: 'openEvent', event: declinedInv, snapshot: declinedInvSnap });
    const decIntents = storeA.getState().dispatch({ type: 'startDetailsAction', action: 'delete' });
    expect(decIntents[0]).toEqual({
      kind: 'scheduleDelete',
      item: { id: 'evt-declined', etag: 'etag-dec', title: 'Declined inv' },
    });
    expect(storeA.getState().session.active.kind).toBe('idle');

    // 3. 1-on-1 non-declined Received Invitation (has_guests=false, external organizer) does NOT delete immediately.
    const receivedInv = makeEvent({ id: 'evt-rec-inv', etag: 'etag-ri', summary: '1:1 Invite' });
    const receivedInvSnap = makeSnapshot({
      id: 'evt-rec-inv',
      etag: 'etag-ri',
      summary: '1:1 Invite',
      has_guests: false,
      participation: 'accepted',
      organizer: 'ada@example.org',
      attendees: ['me@example.test'],
      attendee_statuses: [{ email: 'me@example.test', is_self: true, status: 'accepted' }],
    });
    storeA
      .getState()
      .dispatch({ type: 'openEvent', event: receivedInv, snapshot: receivedInvSnap });
    expect(storeA.getState().dispatch({ type: 'startDetailsAction', action: 'delete' })).toEqual(
      [],
    );
    expect(storeA.getState().session.active.kind).toBe('decline');
    // Dismissing details-opened decline (delete origin) returns to details focusing delete-button.
    storeA.getState().dispatch({ type: 'dismiss', reason: 'cancel' });
    expect(storeA.getState().session.active.kind).toBe('details');
    expect(storeA.getState().session.focusCue?.target).toBe('delete-button');
    storeA.getState().dispatch({ type: 'dismiss' });

    // 4. Non-recurring event with following_task_count > 0 prompts and blocks plain submit until user picks keep/delete.
    const followedEvent = makeEvent({
      id: 'evt-follow',
      etag: 'etag-f',
      summary: 'Product launch',
    });
    const followedSnap = makeSnapshot({
      id: 'evt-follow',
      etag: 'etag-f',
      summary: 'Product launch',
      following_task_count: 3,
    });
    storeA.getState().dispatch({
      type: 'openEvent',
      event: followedEvent,
      snapshot: followedSnap,
      startAction: 'delete',
    });
    expect(storeA.getState().session.active.kind).toBe('delete');
    // Plain submit is blocked when following tasks must be chosen explicitly.
    expect(storeA.getState().dispatch({ type: 'submit' })).toEqual([]);
    expect(storeA.getState().session.active.kind).toBe('delete');

    // Dismissing direct-opened startAction='delete' closes directly to idle (never to details).
    storeA.getState().dispatch({ type: 'dismiss', reason: 'cancel' });
    expect(storeA.getState().session.active.kind).toBe('idle');

    // Re-open and choose confirmDelete({ followingTasksAction: 'delete' }).
    storeA.getState().dispatch({
      type: 'openEvent',
      event: followedEvent,
      snapshot: followedSnap,
      startAction: 'delete',
    });
    const followDeleteIntents = storeA
      .getState()
      .dispatch({ type: 'confirmDelete', followingTasksAction: 'delete' });
    expect(followDeleteIntents).toEqual([
      {
        kind: 'scheduleDelete',
        item: {
          id: 'evt-follow',
          etag: 'etag-f',
          title: 'Product launch',
          followingTasksAction: 'delete',
        },
      },
      { kind: 'restoreCalendarFocus' },
    ]);
    expect(storeA.getState().session.active.kind).toBe('idle');

    // 5. Recurring event with following_task_count > 0:
    //    - 'occurrence' scope omits followingTasksAction and allows plain submit.
    //    - 'series' scope requires followingTasksAction ('keep' | 'delete').
    const recFollow = makeEvent({
      id: 'evt-rec-follow',
      etag: 'etag-rf',
      summary: 'Sprint demo',
      recurring: true,
      recurrence_id: '2027-03-16T10:00:00Z',
    });
    const recFollowSnap = makeSnapshot({
      id: 'evt-rec-follow',
      etag: 'etag-rf',
      summary: 'Sprint demo',
      recurring: true,
      recurrence: { frequency: 'weekly' },
      following_task_count: 2,
    });
    storeA.getState().dispatch({
      type: 'openEvent',
      event: recFollow,
      snapshot: recFollowSnap,
      startAction: 'delete',
    });
    expect(storeA.getState().session.active.kind).toBe('delete');
    // Default scope is 'occurrence' -> plain submit succeeds and omits followingTasksAction!
    const occDel = storeA.getState().dispatch({ type: 'submit' });
    expect(occDel[0]).toEqual({
      kind: 'scheduleDelete',
      item: {
        id: 'evt-rec-follow',
        etag: 'etag-rf',
        title: 'Sprint demo',
        scope: 'occurrence',
        recurrenceID: '2027-03-16T10:00:00Z',
      },
    });

    // Switch scope to 'series' -> plain submit blocked; confirmDelete({ followingTasksAction: 'keep' }) succeeds.
    storeA.getState().dispatch({
      type: 'openEvent',
      event: recFollow,
      snapshot: recFollowSnap,
      startAction: 'delete',
    });
    storeA.getState().dispatch({ type: 'setDeleteScope', scope: 'series' });
    expect(storeA.getState().dispatch({ type: 'submit' })).toEqual([]);
    const seriesDel = storeA
      .getState()
      .dispatch({ type: 'confirmDelete', followingTasksAction: 'keep' });
    expect(seriesDel[0]).toEqual({
      kind: 'scheduleDelete',
      item: {
        id: 'evt-rec-follow',
        etag: 'etag-rf',
        title: 'Sprint demo',
        scope: 'series',
        followingTasksAction: 'keep',
      },
    });
  });

  it('clears preservedDraft strictly scope-aware on delete (occurrence vs following vs series) while keeping unrelated drafts intact', () => {
    const recSnap = makeSnapshot({
      id: 'evt-series',
      etag: 'etag-s',
      summary: 'Weekly sync',
      recurring: true,
      recurrence: { frequency: 'weekly' },
    });
    const occ1 = makeEvent({
      id: 'evt-series',
      etag: 'etag-s',
      summary: 'Weekly sync',
      recurring: true,
      recurrence_id: '2027-03-09T10:00:00Z',
    });
    const occ2 = makeEvent({
      id: 'evt-series',
      etag: 'etag-s',
      summary: 'Weekly sync',
      recurring: true,
      recurrence_id: '2027-03-16T10:00:00Z',
    });
    const occ3 = makeEvent({
      id: 'evt-series',
      etag: 'etag-s',
      summary: 'Weekly sync',
      recurring: true,
      recurrence_id: '2027-03-23T10:00:00Z',
    });
    const unrelated = makeEvent({ id: 'evt-other', etag: 'etag-o', summary: 'Other solo' });
    const unrelatedSnap = makeSnapshot({ id: 'evt-other', etag: 'etag-o', summary: 'Other solo' });

    const setupDraft = (
      event: CalendarEvent | 'new',
      scope: 'occurrence' | 'following' | 'series' = 'occurrence',
    ) => {
      const h = makeHarness();
      if (event === 'new') {
        h.storeA.getState().dispatch({ type: 'openNew' });
        h.storeA
          .getState()
          .dispatch({ type: 'updateEditorField', patch: { summary: 'New draft' } });
      } else {
        h.storeA.getState().dispatch({
          type: 'openEdit',
          event,
          snapshot: event.id === 'evt-series' ? recSnap : unrelatedSnap,
          scope,
          preferQuickEdit: false,
        });
        h.storeA
          .getState()
          .dispatch({ type: 'updateEditorField', patch: { summary: 'Unsaved edit' } });
      }
      // Deep-link preempts draft into preservedDraft so auto-resume doesn't pull it out before inspection.
      h.storeA
        .getState()
        .dispatch({ type: 'syncContext', context: { deepLinkEventID: 'evt-hold' } });
      expect(h.storeA.getState().session.preservedDraft).not.toBeNull();
      return h.storeA;
    };

    // 1. Deleting unrelated solo event keeps both 'new' draft and recurring draft intact.
    const sNew = setupDraft('new');
    sNew.getState().dispatch({
      type: 'openEvent',
      event: unrelated,
      snapshot: unrelatedSnap,
      startAction: 'delete',
    });
    expect(sNew.getState().session.preservedDraft?.selection).toBe('new');

    // 2. Single-occurrence delete on occ2 clears occ2's draft, keeps occ1's draft, AND keeps whole-series draft!
    const sOccSame = setupDraft(occ2, 'occurrence');
    sOccSame
      .getState()
      .dispatch({ type: 'openEvent', event: occ2, snapshot: recSnap, startAction: 'delete' });
    sOccSame.getState().dispatch({ type: 'submit' }); // default scope: occurrence
    expect(sOccSame.getState().session.preservedDraft).toBeNull();

    const sOccOther = setupDraft(occ1, 'occurrence');
    sOccOther
      .getState()
      .dispatch({ type: 'openEvent', event: occ2, snapshot: recSnap, startAction: 'delete' });
    sOccOther.getState().dispatch({ type: 'submit' });
    expect(sOccOther.getState().session.preservedDraft).not.toBeNull();

    const sSeriesKept = setupDraft(occ2, 'series');
    sSeriesKept
      .getState()
      .dispatch({ type: 'openEvent', event: occ2, snapshot: recSnap, startAction: 'delete' });
    sSeriesKept.getState().dispatch({ type: 'submit' });
    expect(sSeriesKept.getState().session.preservedDraft).not.toBeNull();

    // 3. Whole-series delete clears occurrence draft, following draft, AND series draft, while keeping unrelated event draft.
    for (const draftScope of ['occurrence', 'following', 'series'] as const) {
      const store = setupDraft(occ1, draftScope);
      store
        .getState()
        .dispatch({ type: 'openEvent', event: occ2, snapshot: recSnap, startAction: 'delete' });
      store.getState().dispatch({ type: 'setDeleteScope', scope: 'series' });
      store.getState().dispatch({ type: 'submit' });
      expect(store.getState().session.preservedDraft).toBeNull();
    }
    const sUnrelated = setupDraft(unrelated, 'series');
    sUnrelated
      .getState()
      .dispatch({ type: 'openEvent', event: occ2, snapshot: recSnap, startAction: 'delete' });
    sUnrelated.getState().dispatch({ type: 'setDeleteScope', scope: 'series' });
    sUnrelated.getState().dispatch({ type: 'submit' });
    expect(sUnrelated.getState().session.preservedDraft).not.toBeNull();

    // 4. 'following' delete from occ2 clears occ2 (at split), occ3 (after split), and whole-series draft,
    //    while keeping occ1 (before split) intact!
    const sFollowAt = setupDraft(occ2, 'occurrence');
    sFollowAt
      .getState()
      .dispatch({ type: 'openEvent', event: occ2, snapshot: recSnap, startAction: 'delete' });
    sFollowAt.getState().dispatch({ type: 'setDeleteScope', scope: 'following' });
    sFollowAt.getState().dispatch({ type: 'submit' });
    expect(sFollowAt.getState().session.preservedDraft).toBeNull();

    const sFollowAfter = setupDraft(occ3, 'occurrence');
    sFollowAfter
      .getState()
      .dispatch({ type: 'openEvent', event: occ2, snapshot: recSnap, startAction: 'delete' });
    sFollowAfter.getState().dispatch({ type: 'setDeleteScope', scope: 'following' });
    sFollowAfter.getState().dispatch({ type: 'submit' });
    expect(sFollowAfter.getState().session.preservedDraft).toBeNull();

    const sFollowSeries = setupDraft(occ1, 'series');
    sFollowSeries
      .getState()
      .dispatch({ type: 'openEvent', event: occ2, snapshot: recSnap, startAction: 'delete' });
    sFollowSeries.getState().dispatch({ type: 'setDeleteScope', scope: 'following' });
    sFollowSeries.getState().dispatch({ type: 'submit' });
    expect(sFollowSeries.getState().session.preservedDraft).toBeNull();

    const sFollowBefore = setupDraft(occ1, 'occurrence');
    sFollowBefore
      .getState()
      .dispatch({ type: 'openEvent', event: occ2, snapshot: recSnap, startAction: 'delete' });
    sFollowBefore.getState().dispatch({ type: 'setDeleteScope', scope: 'following' });
    sFollowBefore.getState().dispatch({ type: 'submit' });
    expect(sFollowBefore.getState().session.preservedDraft).not.toBeNull();
  });
});

describe('non-invitation Phone look Back matrix (private back-action)', () => {
  const CAL_READONLY: CalendarResource = {
    id: 'cal-ro',
    name: 'Holidays',
    color: '#6b7280',
    hidden: false,
    read_only: true,
    sync_connection_id: undefined,
  } as CalendarResource;

  it('stays open while pending, catches unparsed TimeCombobox inputValidity even when untouched, and enforces reminder/recurrence numeric bounds with exact focusCue', () => {
    const { storeA } = makeHarness({ context: { isPhone: true } });
    const event = makeEvent({ id: 'evt-p1', etag: 'etag-p1', summary: 'Standup' });
    const snap = makeSnapshot({ id: 'evt-p1', etag: 'etag-p1', summary: 'Standup' });

    // 1. Unparsed TimeCombobox start/end invalid text is caught even when editor is otherwise untouched!
    storeA.getState().dispatch({ type: 'openEdit', event, snapshot: snap, preferQuickEdit: false });
    storeA.getState().dispatch({ type: 'setTimeInputValidity', field: 'start', valid: false });
    expect(storeA.getState().dispatch({ type: 'phoneBack' })).toEqual([]);
    expect(storeA.getState().session.active.kind).toBe('editor');
    expect(storeA.getState().session.focusCue?.target).toBe('start-time');

    storeA.getState().dispatch({ type: 'setTimeInputValidity', field: 'start', valid: true });
    storeA.getState().dispatch({ type: 'setTimeInputValidity', field: 'end', valid: false });
    expect(storeA.getState().dispatch({ type: 'phoneBack' })).toEqual([]);
    expect(storeA.getState().session.active.kind).toBe('editor');
    expect(storeA.getState().session.focusCue?.target).toBe('end-time');
    storeA.getState().dispatch({ type: 'setTimeInputValidity', field: 'end', valid: true });

    // 2. Reminder numeric bounds -> stays open, sets numericError, exact alarm focusCue with key.
    storeA.getState().dispatch({
      type: 'setEditorAlarms',
      alarms: [{ key: 7, value: '99999', unit: 'days' }],
    });
    expect(storeA.getState().dispatch({ type: 'phoneBack' })).toEqual([]);
    let active = storeA.getState().session.active;
    expect(active.kind).toBe('editor');
    if (active.kind === 'editor') {
      expect(active.numericError?.field).toBe('alarm');
    }
    expect(storeA.getState().session.focusCue?.target).toBe('alarm');
    expect(storeA.getState().session.focusCue?.key).toBe(7);

    // Fix alarm, break recurrence interval -> focuses recurrence-interval.
    storeA.getState().dispatch({ type: 'setEditorAlarms', alarms: [] });
    storeA.getState().dispatch({
      type: 'setEditorRecurrence',
      recurrence: { frequency: 'weekly', interval: 0 },
    });
    expect(storeA.getState().dispatch({ type: 'phoneBack' })).toEqual([]);
    expect(storeA.getState().session.active.kind).toBe('editor');
    expect(storeA.getState().session.focusCue?.target).toBe('recurrence-interval');

    // Break recurrence count -> focuses recurrence-count.
    storeA.getState().dispatch({
      type: 'setEditorRecurrence',
      recurrence: { frequency: 'weekly', interval: 1, count: 10001 },
    });
    expect(storeA.getState().dispatch({ type: 'phoneBack' })).toEqual([]);
    expect(storeA.getState().session.active.kind).toBe('editor');
    expect(storeA.getState().session.focusCue?.target).toBe('recurrence-count');

    // 3. Fix recurrence -> Phone Back auto-saves via patchEvent, and a second Phone Back while pending stays open!
    storeA.getState().dispatch({
      type: 'setEditorRecurrence',
      recurrence: { frequency: 'weekly', interval: 1, count: 5 },
    });
    const saveIntents = storeA.getState().dispatch({ type: 'phoneBack' });
    expect(saveIntents[0]?.kind).toBe('patchEvent');
    expect(storeA.getState().session.pendingOp?.kind).toBe('patchEvent');

    // Pending stay: second phoneBack does nothing and keeps editor open.
    expect(storeA.getState().dispatch({ type: 'phoneBack' })).toEqual([]);
    expect(storeA.getState().session.active.kind).toBe('editor');
    expect(storeA.getState().session.pendingOp?.kind).toBe('patchEvent');
  });

  it('closes cleanly for untouched/Mail-seeded/read-only editors and direct-delete/timeChange/duplicate/error states, and returns to details for details-opened confirmations', () => {
    const { storeA } = makeHarness({
      context: { isPhone: true, calendars: [CAL_PRIMARY, CAL_WORK, CAL_READONLY] },
    });

    // 1. Untouched Mail-seeded new event closes cleanly without creating an unconfirmed event!
    storeA.getState().dispatch({
      type: 'openNew',
      seed: {
        title: 'Suggested flight',
        location: 'SEA Airport',
        linkedEmail: { message_id: 'msg-1', subject: 'Flight' },
      },
    });
    expect(hasDirtyDraft(storeA.getState().session)).toBe(true); // Shell dirty
    const seedBack = storeA.getState().dispatch({ type: 'phoneBack' });
    expect(seedBack).toEqual([{ kind: 'restoreCalendarFocus' }]);
    expect(storeA.getState().session.active.kind).toBe('idle');
    expect(storeA.getState().session.pendingOp).toBeNull();

    // 2. Quick-create expanded via More options auto-saves on Phone Back!
    storeA.getState().dispatch({
      type: 'openQuickCreate',
      draft: makeQuickDraft({ summary: '' }),
    });
    storeA.getState().dispatch({ type: 'updateQuickField', patch: { summary: 'Dentist' } });
    storeA.getState().dispatch({ type: 'expandToFullEditor' });
    const expandBack = storeA.getState().dispatch({ type: 'phoneBack' });
    expect(expandBack[0]?.kind).toBe('createEvent');
    const createOpID = expandBack[0]?.kind === 'createEvent' ? expandBack[0].opID : -1;
    storeA
      .getState()
      .dispatch({ type: 'settleMutation', settlement: { opID: createOpID, ok: true } });
    expect(storeA.getState().session.active.kind).toBe('idle');

    // 3. Read-only editor closes cleanly without saving even if somehow modified.
    const roEvent = makeEvent({
      id: 'evt-ro',
      etag: 'etag-ro',
      calendar_id: 'cal-ro',
      summary: 'Holiday',
    });
    const roSnap = makeSnapshot({
      id: 'evt-ro',
      etag: 'etag-ro',
      calendar_id: 'cal-ro',
      summary: 'Holiday',
    });
    storeA
      .getState()
      .dispatch({ type: 'openEdit', event: roEvent, snapshot: roSnap, preferQuickEdit: false });
    storeA.getState().dispatch({ type: 'updateEditorField', patch: { summary: 'Edited holiday' } });
    const roBack = storeA.getState().dispatch({ type: 'phoneBack' });
    expect(roBack).toEqual([{ kind: 'restoreCalendarFocus' }]);
    expect(storeA.getState().session.active.kind).toBe('idle');

    // 4. Direct-opened delete (startAction='delete') closes to idle; details-opened delete returns to details focusing delete-button.
    const followedEvent = makeEvent({ id: 'evt-del-p', etag: 'etag-dp', summary: 'Launch' });
    const followedSnap = makeSnapshot({
      id: 'evt-del-p',
      etag: 'etag-dp',
      summary: 'Launch',
      following_task_count: 1,
    });
    storeA.getState().dispatch({
      type: 'openEvent',
      event: followedEvent,
      snapshot: followedSnap,
      startAction: 'delete',
    });
    expect(storeA.getState().session.active.kind).toBe('delete');
    storeA.getState().dispatch({ type: 'phoneBack' });
    expect(storeA.getState().session.active.kind).toBe('idle');

    storeA.getState().dispatch({ type: 'openEvent', event: followedEvent, snapshot: followedSnap });
    storeA.getState().dispatch({ type: 'startDetailsAction', action: 'delete' });
    expect(storeA.getState().session.active.kind).toBe('delete');
    storeA.getState().dispatch({ type: 'phoneBack' });
    expect(storeA.getState().session.active.kind).toBe('details');
    expect(storeA.getState().session.focusCue?.target).toBe('delete-button');
    storeA.getState().dispatch({ type: 'phoneBack' });
    expect(storeA.getState().session.active.kind).toBe('idle');

    // 5. editScope with timeChange closes to idle; details-opened editScope returns to details focusing edit-button; editScope with error closes to idle.
    const recEvent = makeEvent({
      id: 'evt-rec-p',
      etag: 'etag-rp',
      recurring: true,
      recurrence_id: '2027-03-16T10:00:00Z',
    });
    const recSnap = makeSnapshot({
      id: 'evt-rec-p',
      etag: 'etag-rp',
      recurring: true,
      recurrence: { frequency: 'weekly' },
    });
    storeA.getState().dispatch({
      type: 'openGridTimeChange',
      event: recEvent,
      snapshot: recSnap,
      timeChange: { kind: 'resize', end: '2027-03-16T12:00:00' },
    });
    storeA.getState().dispatch({ type: 'phoneBack' });
    expect(storeA.getState().session.active.kind).toBe('idle');

    storeA.getState().dispatch({ type: 'openEvent', event: recEvent, snapshot: recSnap });
    storeA.getState().dispatch({ type: 'startDetailsAction', action: 'edit' });
    expect(storeA.getState().session.active.kind).toBe('editScope');
    storeA.getState().dispatch({ type: 'phoneBack' });
    expect(storeA.getState().session.active.kind).toBe('details');
    expect(storeA.getState().session.focusCue?.target).toBe('edit-button');

    // 6. duplicate closes cleanly to idle.
    storeA.getState().dispatch({ type: 'startDetailsAction', action: 'duplicate' });
    expect(storeA.getState().session.active.kind).toBe('duplicate');
    storeA.getState().dispatch({ type: 'phoneBack' });
    expect(storeA.getState().session.active.kind).toBe('idle');

    // 7. editScope with an error closes cleanly to idle on Phone Back.
    storeA.getState().dispatch({
      type: 'openGridTimeChange',
      event: recEvent,
      snapshot: recSnap,
      timeChange: { kind: 'resize', end: '2027-03-16T12:00:00' },
    });
    const dragSubmit = storeA.getState().dispatch({ type: 'submit' });
    const dragOpID = dragSubmit[0]?.kind === 'commitGridTimeChange' ? dragSubmit[0].opID : -1;
    storeA.getState().dispatch({
      type: 'settleMutation',
      settlement: { opID: dragOpID, ok: false, message: 'Server error' },
    });
    storeA.getState().dispatch({ type: 'phoneBack' });
    expect(storeA.getState().session.active.kind).toBe('idle');
  });

  it('surfaces exact focusCue for every dirty validation error, auto-saves untouched zero-duration edits, and distinguishes whitespace-only Phone quick-create sheet dirtiness from Shell dirtiness', () => {
    const { slot, storeA } = makeHarness({ context: { isPhone: true } });

    // 1. Dirty validation errors with exact focusCue on Phone Back:
    storeA.getState().dispatch({ type: 'openNew' });

    // Blank title when dirty (e.g. location typed, title still blank) -> focuses 'title'.
    storeA.getState().dispatch({ type: 'updateEditorField', patch: { location: 'Cafe' } });
    expect(storeA.getState().dispatch({ type: 'phoneBack' })).toEqual([]);
    expect(storeA.getState().session.focusCue?.target).toBe('title');
    const blankTitleActive = storeA.getState().session.active;
    if (blankTitleActive.kind === 'editor') {
      expect(blankTitleActive.titleError).toBe('Enter an event title.');
    }

    // Whitespace-only title when dirty -> still blocks Phone Back and focuses 'title'.
    storeA.getState().dispatch({ type: 'updateEditorField', patch: { summary: '   ' } });
    expect(storeA.getState().dispatch({ type: 'phoneBack' })).toEqual([]);
    expect(storeA.getState().session.focusCue?.target).toBe('title');
    const whitespaceTitleActive = storeA.getState().session.active;
    if (whitespaceTitleActive.kind === 'editor') {
      expect(whitespaceTitleActive.titleError).toBe('Enter an event title.');
    }

    // Missing calendar -> focuses 'calendar'.
    storeA
      .getState()
      .dispatch({ type: 'updateEditorField', patch: { summary: 'Lunch', calendar_id: '' } });
    expect(storeA.getState().dispatch({ type: 'phoneBack' })).toEqual([]);
    expect(storeA.getState().session.focusCue?.target).toBe('calendar');
    storeA.getState().dispatch({ type: 'updateEditorField', patch: { calendar_id: 'cal-1' } });

    // Missing start date -> focuses 'start-date'.
    storeA.getState().dispatch({ type: 'updateEditorField', patch: { start: '' } });
    expect(storeA.getState().dispatch({ type: 'phoneBack' })).toEqual([]);
    expect(storeA.getState().session.focusCue?.target).toBe('start-date');

    // Same-day timed end <= start -> focuses 'end-time'.
    storeA.getState().dispatch({
      type: 'updateEditorField',
      patch: { start: '2027-03-16T11:00:00', end: '2027-03-16T10:00:00' },
    });
    expect(storeA.getState().dispatch({ type: 'phoneBack' })).toEqual([]);
    expect(storeA.getState().session.focusCue?.target).toBe('end-time');

    // Multi-day end < start -> focuses 'end-date'.
    storeA.getState().dispatch({
      type: 'updateEditorField',
      patch: { start: '2027-03-16T11:00:00', end: '2027-03-15T12:00:00' },
    });
    expect(storeA.getState().dispatch({ type: 'phoneBack' })).toEqual([]);
    expect(storeA.getState().session.focusCue?.target).toBe('end-date');

    // Recurrence until before start date -> focuses 'recurrence-until'.
    storeA.getState().dispatch({
      type: 'updateEditorField',
      patch: {
        start: '2027-03-16T11:00:00',
        end: '2027-03-16T12:00:00',
        recurrence: { frequency: 'daily', until: '2027-03-15' },
      },
    });
    expect(storeA.getState().dispatch({ type: 'phoneBack' })).toEqual([]);
    expect(storeA.getState().session.focusCue?.target).toBe('recurrence-until');
    storeA.getState().dispatch({ type: 'dismiss' });

    // 2. Untouched zero-duration edit skips timing validation and auto-saves on Phone Back!
    const zeroEvent = makeEvent({
      id: 'evt-zero-p',
      etag: 'etag-zp',
      summary: 'Ping',
      start: '2027-03-16T11:00:00Z',
      end: '2027-03-16T11:00:00Z',
    });
    const zeroSnap = makeSnapshot({
      id: 'evt-zero-p',
      etag: 'etag-zp',
      summary: 'Ping',
      start: '2027-03-16T11:00:00Z',
      end: '2027-03-16T11:00:00Z',
      wall_start: '2027-03-16T11:00:00',
      wall_end: '2027-03-16T11:00:00',
    });
    storeA
      .getState()
      .dispatch({ type: 'openEdit', event: zeroEvent, snapshot: zeroSnap, preferQuickEdit: false });
    storeA.getState().dispatch({ type: 'updateEditorField', patch: { summary: 'Ping updated' } });
    const zeroBack = storeA.getState().dispatch({ type: 'phoneBack' });
    expect(zeroBack[0]?.kind).toBe('patchEvent');
    const zeroOpID = zeroBack[0]?.kind === 'patchEvent' ? zeroBack[0].opID : -1;
    storeA
      .getState()
      .dispatch({ type: 'settleMutation', settlement: { opID: zeroOpID, ok: true } });

    // 3. Phone quick-create sheet dirtiness across every field + pre-filled title vs Shell dirtiness:
    storeA.getState().dispatch({ type: 'openQuickCreate', draft: makeQuickDraft({ summary: '' }) });
    expect(isPhoneQuickCreateSheetDirty(storeA.getState().session)).toBe(false);
    expect(hasDirtyDraft(storeA.getState().session)).toBe(false);
    expect(hasCalendarDraftInSlot(slot.getState(), 'user-a')).toBe(false);

    storeA.getState().dispatch({ type: 'updateQuickField', patch: { summary: '   ' } });
    // Phone quick-create sheet treats whitespace-only text as dirty (protects stray taps/swipes),
    // while Shell dirtiness and Navigation Rail slot stay clean!
    expect(isPhoneQuickCreateSheetDirty(storeA.getState().session)).toBe(true);
    expect(hasDirtyDraft(storeA.getState().session)).toBe(false);
    expect(hasCalendarDraftInSlot(slot.getState(), 'user-a')).toBe(false);
    storeA.getState().dispatch({ type: 'phoneBack' });
    expect(storeA.getState().session.active.kind).toBe('idle');

    // Every individual quick-create field change arms Phone quick-create sheet discard protection.
    const quickFieldChanges: Array<() => void> = [
      () => storeA.getState().dispatch({ type: 'updateQuickField', patch: { summary: 'Dentist' } }),
      () => storeA.getState().dispatch({ type: 'updateQuickField', patch: { day: '2027-03-17' } }),
      () => storeA.getState().dispatch({ type: 'setQuickStart', start: 12 * 60 }),
      () => storeA.getState().dispatch({ type: 'setQuickEnd', end: 11 * 60 + 30 }),
      () => storeA.getState().dispatch({ type: 'setQuickAllDay', allDay: true }),
      () =>
        storeA.getState().dispatch({ type: 'updateQuickField', patch: { calendar_id: 'cal-2' } }),
      () =>
        storeA
          .getState()
          .dispatch({ type: 'updateQuickField', patch: { location: 'Tamarind Tree' } }),
    ];
    for (const applyChange of quickFieldChanges) {
      storeA
        .getState()
        .dispatch({ type: 'openQuickCreate', draft: makeQuickDraft({ summary: '' }) });
      expect(isPhoneQuickCreateSheetDirty(storeA.getState().session)).toBe(false);
      applyChange();
      expect(isPhoneQuickCreateSheetDirty(storeA.getState().session)).toBe(true);
      storeA.getState().dispatch({ type: 'dismiss' });
    }

    // A pre-populated title (even with identical before & draft) still counts as dirty on the Phone sheet.
    const prefilledDraft = makeQuickDraft({ summary: 'Restored title' });
    storeA
      .getState()
      .dispatch({ type: 'openQuickCreate', draft: prefilledDraft, before: prefilledDraft });
    expect(isPhoneQuickCreateSheetDirty(storeA.getState().session)).toBe(true);
    storeA.getState().dispatch({ type: 'dismiss' });

    // 4. quickEdit Escape returns to details focusing heading; Cancel and Phone Back return to details focusing edit-button.
    const quickEvt = makeEvent({ id: 'evt-qe-back', etag: 'etag-qeb', summary: 'Quick back' });
    const quickSnap = makeSnapshot({ id: 'evt-qe-back', etag: 'etag-qeb', summary: 'Quick back' });
    storeA.getState().dispatch({ type: 'openEvent', event: quickEvt, snapshot: quickSnap });
    storeA.getState().dispatch({ type: 'startDetailsAction', action: 'edit' });
    expect(storeA.getState().session.active.kind).toBe('quickForm');
    storeA.getState().dispatch({ type: 'dismiss', reason: 'escape-key' });
    expect(storeA.getState().session.active.kind).toBe('details');
    expect(storeA.getState().session.focusCue?.target).toBe('heading');

    storeA.getState().dispatch({ type: 'startDetailsAction', action: 'edit' });
    storeA.getState().dispatch({ type: 'phoneBack' });
    expect(storeA.getState().session.active.kind).toBe('details');
    expect(storeA.getState().session.focusCue?.target).toBe('edit-button');
  });
});

describe('multi-step edge-case regressions (remount/overlay during pending non-draft ops, queued delete races, mid-refetch return, stale occurrences, late duplicate defaults)', () => {
  const CAL_READONLY: CalendarResource = {
    id: 'cal-ro',
    name: 'Holidays (.ics)',
    color: '#6b7280',
    hidden: false,
    read_only: true,
    sync_connection_id: undefined,
  } as CalendarResource;

  it('preserves unrelated Draft A across remount and overlay while Move or Duplicate on Event B is in flight (both success and 412/error failure)', () => {
    const eventA = makeEvent({ id: 'evt-a', etag: 'etag-a', summary: 'Draft A' });
    const snapA = makeSnapshot({ id: 'evt-a', etag: 'etag-a', summary: 'Draft A' });
    const eventB = makeEvent({ id: 'evt-b', etag: 'etag-b', summary: 'Event B' });
    const snapB = makeSnapshot({ id: 'evt-b', etag: 'etag-b', summary: 'Event B' });

    const setupWithPreservedA = () => {
      const { storeA } = makeHarness();
      storeA.getState().dispatch({ type: 'openEdit', event: eventA, snapshot: snapA });
      storeA
        .getState()
        .dispatch({ type: 'updateQuickField', patch: { summary: 'Draft A unsaved' } });
      storeA.getState().dispatch({ type: 'openEvent', event: eventB, snapshot: snapB });
      expect(storeA.getState().session.preservedDraft?.kind).toBe('quickForm');
      return storeA;
    };

    // 1. Move to Calendar on B + unmount/remount while pending + success -> Draft A survives and auto-resumes!
    const sMoveRemount = setupWithPreservedA();
    const moveIntents = sMoveRemount
      .getState()
      .dispatch({ type: 'moveToCalendar', calendarID: 'cal-2' });
    const moveOp = moveIntents[0]!.kind === 'patchEvent' ? moveIntents[0]!.opID : -1;
    sMoveRemount.getState().dispatch({ type: 'unmountView' });
    sMoveRemount.getState().dispatch({ type: 'mountView' });
    // Draft A MUST NOT auto-resume while Move B is still pending!
    expect(sMoveRemount.getState().session.active.kind).toBe('idle');
    expect(sMoveRemount.getState().session.preservedDraft?.kind).toBe('quickForm');
    sMoveRemount
      .getState()
      .dispatch({ type: 'settleMutation', settlement: { opID: moveOp, ok: true } });
    // After Move B succeeds, Draft A cleanly resumes intact!
    const resumedAfterMove = sMoveRemount.getState().session.active;
    expect(resumedAfterMove.kind).toBe('quickForm');
    if (resumedAfterMove.kind === 'quickForm') {
      expect(resumedAfterMove.draft.summary).toBe('Draft A unsaved');
      expect(resumedAfterMove.error).toBe('');
    }

    // 2. Duplicate on B + overlay open/close while pending + 412 failure -> Draft A resumes clean, B's error surfaces via toast + refetchEvent for B (NOT A)!
    const sDupOverlayFail = setupWithPreservedA();
    sDupOverlayFail.getState().dispatch({ type: 'startDetailsAction', action: 'duplicate' });
    const dupIntents = sDupOverlayFail.getState().dispatch({ type: 'submit' });
    const dupOp = dupIntents[0]!.kind === 'duplicateEvent' ? dupIntents[0]!.opID : -1;
    sDupOverlayFail
      .getState()
      .dispatch({ type: 'syncContext', context: { externalOverlayOpen: true } });
    sDupOverlayFail
      .getState()
      .dispatch({ type: 'syncContext', context: { externalOverlayOpen: false } });
    // Draft A stays preserved while Duplicate B is pending.
    expect(sDupOverlayFail.getState().session.active.kind).toBe('idle');
    expect(sDupOverlayFail.getState().session.preservedDraft?.kind).toBe('quickForm');

    const failIntents = sDupOverlayFail.getState().dispatch({
      type: 'settleMutation',
      settlement: { opID: dupOp, ok: false, status: 412, message: 'Event B changed' },
    });
    expect(failIntents).toContainEqual({
      kind: 'showToast',
      message: 'Event B changed',
      tone: 'error',
    });
    expect(failIntents).toContainEqual({ kind: 'refetchEvent', eventID: 'evt-b' });
    expect(failIntents).not.toContainEqual({ kind: 'refetchEvent', eventID: 'evt-a' });
    const resumedAfterFail = sDupOverlayFail.getState().session.active;
    expect(resumedAfterFail.kind).toBe('quickForm');
    if (resumedAfterFail.kind === 'quickForm') {
      expect(resumedAfterFail.draft.summary).toBe('Draft A unsaved');
      expect(resumedAfterFail.error).toBe('');
      expect(resumedAfterFail.conflictStale).toBe(false);
    }
  });

  it('cancels queued Delete when Move to Calendar starts or replacePrompt opens, so refetch ready never fires a racing delete', () => {
    const eventA = makeEvent({ id: 'evt-a', etag: 'etag-a', summary: 'Draft A' });
    const snapA = makeSnapshot({ id: 'evt-a', etag: 'etag-a', summary: 'Draft A' });
    const eventB = makeEvent({ id: 'evt-b', etag: 'etag-b', summary: 'Event B' });
    const snapB = makeSnapshot({ id: 'evt-b', etag: 'etag-b', summary: 'Event B' });

    // 1. Queued delete + Move to Calendar -> refetch ready MUST NOT emit scheduleDelete while Move is pending!
    const { storeA: s1 } = makeHarness();
    s1.getState().dispatch({
      type: 'openEvent',
      event: eventB,
      snapshot: snapB,
      detailsStatus: 'refetching',
    });
    s1.getState().dispatch({ type: 'pressDeleteKey' });
    const moveIntents = s1.getState().dispatch({ type: 'moveToCalendar', calendarID: 'cal-2' });
    expect(moveIntents[0]?.kind).toBe('patchEvent');
    const refetchWhileMoving = s1.getState().dispatch({
      type: 'syncContext',
      context: { detailsStatus: 'ready', snapshot: snapB },
    });
    expect(refetchWhileMoving).toEqual([]);
    expect(s1.getState().session.pendingOp?.kind).toBe('patchEvent');

    // 2. Queued delete + Edit opening replacePrompt -> refetch ready MUST NOT delete Event B underneath replacePrompt!
    const { storeA: s2 } = makeHarness();
    s2.getState().dispatch({ type: 'openEdit', event: eventA, snapshot: snapA });
    s2.getState().dispatch({ type: 'updateQuickField', patch: { summary: 'Draft A dirty' } });
    s2.getState().dispatch({
      type: 'openEvent',
      event: eventB,
      snapshot: snapB,
      detailsStatus: 'refetching',
    });
    s2.getState().dispatch({ type: 'pressDeleteKey' });
    s2.getState().dispatch({ type: 'startDetailsAction', action: 'edit' });
    expect(s2.getState().session.replacePrompt?.kind).toBe('edit');
    const refetchUnderPrompt = s2.getState().dispatch({
      type: 'syncContext',
      context: { detailsStatus: 'ready', snapshot: snapB },
    });
    expect(refetchUnderPrompt).toEqual([]);
    expect(s2.getState().session.replacePrompt?.kind).toBe('edit');
    expect(s2.getState().session.active.kind).toBe('details');
  });

  it('preserves refetching detailsStatus when returning from quickEdit/editScope/delete, avoids trusting leftover visit context, and blocks stale-occurrence confirmations while allowing manual duplicate', () => {
    const { storeA } = makeHarness();
    const cachedSolo = makeSnapshot({
      id: 'evt-mid',
      etag: 'etag-mid',
      summary: 'Mid refetch',
      following_task_count: 0,
    });
    const midEvent = makeEvent({ id: 'evt-mid', etag: 'etag-mid', summary: 'Mid refetch' });

    // 1. Return to details mid-refetch via quickEdit Cancel/Escape/PhoneBack keeps detailsStatus='refetching'.
    storeA.getState().dispatch({
      type: 'openEvent',
      event: midEvent,
      snapshot: cachedSolo,
      detailsStatus: 'refetching',
    });
    storeA.getState().dispatch({ type: 'startDetailsAction', action: 'edit' });
    expect(storeA.getState().session.active.kind).toBe('quickForm');
    storeA.getState().dispatch({ type: 'dismiss', reason: 'escape-key' });
    let backInDetails = storeA.getState().session.active;
    expect(backInDetails.kind).toBe('details');
    if (backInDetails.kind === 'details') {
      expect(backInDetails.detailsStatus).toBe('refetching');
    }
    // Pressing Delete now queues instead of firing immediately on cached data!
    expect(storeA.getState().dispatch({ type: 'pressDeleteKey' })).toEqual([]);
    expect(storeA.getState().session.active.kind).toBe('details');
    // Fresh refetch arrives with following tasks -> opens delete confirmation!
    storeA.getState().dispatch({
      type: 'syncContext',
      context: {
        detailsStatus: 'ready',
        snapshot: makeSnapshot({ ...cachedSolo, following_task_count: 1 }),
      },
    });
    expect(storeA.getState().session.active.kind).toBe('delete');
    storeA.getState().dispatch({ type: 'dismiss' });

    // 2. Leftover context.snapshot / detailsStatus from previous visit is NOT trusted on reopen,
    //    and unrelated syncContext({ today }) never rolls back a newer openEvent snapshot!
    const snapOld = makeSnapshot({ id: 'evt-visit', etag: 'etag-old', summary: 'Old' });
    const snapNew = makeSnapshot({ id: 'evt-visit', etag: 'etag-new', summary: 'New' });
    const evtVisit = makeEvent({ id: 'evt-visit', etag: 'etag-new', summary: 'New' });
    storeA.getState().dispatch({
      type: 'syncContext',
      context: { detailsStatus: 'ready', snapshot: snapOld },
    });
    // Reopen without explicit snapshot/status with startAction='delete' -> waits (loading), does NOT delete using snapOld!
    expect(
      storeA.getState().dispatch({ type: 'openEvent', event: evtVisit, startAction: 'delete' }),
    ).toEqual([]);
    expect(storeA.getState().session.active.kind).toBe('details');
    storeA.getState().dispatch({ type: 'dismiss' });

    // Open with snapNew while context still holds snapOld; unrelated syncContext({ today }) MUST NOT roll snapshot back to snapOld!
    storeA.getState().dispatch({ type: 'openEvent', event: evtVisit, snapshot: snapNew });
    storeA.getState().dispatch({ type: 'syncContext', context: { today: '2027-03-17' } });
    const delWithNew = storeA.getState().dispatch({ type: 'pressDeleteKey' });
    expect(delWithNew[0]).toEqual({
      kind: 'scheduleDelete',
      item: { id: 'evt-visit', etag: 'etag-new', title: 'New' },
    });

    // Leftover detailsStatus='error' from a failed event does not poison opening a different event.
    storeA.getState().dispatch({ type: 'syncContext', context: { detailsStatus: 'error' } });
    storeA.getState().dispatch({ type: 'openEvent', event: midEvent, snapshot: cachedSolo });
    backInDetails = storeA.getState().session.active;
    expect(backInDetails.kind).toBe('details');
    if (backInDetails.kind === 'details') {
      expect(backInDetails.detailsStatus).toBe('ready');
    }
    storeA.getState().dispatch({ type: 'dismiss' });

    // 3. Series change while delete or editScope is open blocks confirming on the stale occurrence;
    //    manual duplicate still works on a stale occurrence while startAction='duplicate' waits on staleness.
    const occ = makeEvent({
      id: 'evt-stale-rec',
      etag: 'etag-1',
      recurring: true,
      recurrence_id: '2027-03-16T10:00:00Z',
    });
    const occSnap1 = makeSnapshot({
      id: 'evt-stale-rec',
      etag: 'etag-1',
      recurring: true,
      recurrence: { frequency: 'weekly' },
    });
    const occSnap2 = makeSnapshot({ ...occSnap1, etag: 'etag-2' });

    storeA
      .getState()
      .dispatch({ type: 'openEvent', event: occ, snapshot: occSnap1, startAction: 'delete' });
    expect(storeA.getState().session.active.kind).toBe('delete');
    storeA.getState().dispatch({ type: 'syncContext', context: { snapshot: occSnap2 } });
    // Stale occurrence MUST NOT emit scheduleDelete with mismatched etag-2 + old recurrence_id!
    expect(storeA.getState().dispatch({ type: 'submit' })).toEqual([]);
    expect(storeA.getState().session.active.kind).toBe('delete');
    storeA.getState().dispatch({ type: 'dismiss' });

    storeA.getState().dispatch({ type: 'openEvent', event: occ, snapshot: occSnap1 });
    storeA.getState().dispatch({ type: 'startDetailsAction', action: 'edit' });
    expect(storeA.getState().session.active.kind).toBe('editScope');
    storeA.getState().dispatch({ type: 'syncContext', context: { snapshot: occSnap2 } });
    expect(storeA.getState().dispatch({ type: 'submit' })).toEqual([]);
    expect(storeA.getState().session.active.kind).toBe('editScope');
    storeA.getState().dispatch({ type: 'dismiss' });

    // Manual Duplicate on a stale occurrence succeeds, whereas automatic startAction='duplicate' stays in details.
    storeA
      .getState()
      .dispatch({ type: 'openEvent', event: occ, snapshot: occSnap2, startAction: 'duplicate' });
    expect(storeA.getState().session.active.kind).toBe('details');
    storeA.getState().dispatch({ type: 'startDetailsAction', action: 'duplicate' });
    expect(storeA.getState().session.active.kind).toBe('duplicate');
  });

  it('syncs read-only duplicate default calendar when preferences settle late unless the user already picked a calendar', () => {
    const { storeA } = makeHarness({
      context: {
        calendars: [CAL_PRIMARY, CAL_WORK, CAL_READONLY],
        defaultCalendarID: undefined,
        preferencesSettled: false,
      },
    });
    const roEvent = makeEvent({ id: 'evt-ro-late', etag: 'etag-rl', calendar_id: 'cal-ro' });
    const roSnap = makeSnapshot({ id: 'evt-ro-late', etag: 'etag-rl', calendar_id: 'cal-ro' });

    // Opens on fallback cal-1 before preferences settle; updates to cal-2 once defaultCalendarID settles.
    storeA
      .getState()
      .dispatch({ type: 'openEvent', event: roEvent, snapshot: roSnap, startAction: 'duplicate' });
    let dup = storeA.getState().session.active;
    expect(dup.kind).toBe('duplicate');
    if (dup.kind === 'duplicate') {
      expect(dup.calendarID).toBe('cal-1');
    }
    storeA.getState().dispatch({
      type: 'syncContext',
      context: { preferencesSettled: true, defaultCalendarID: 'cal-2' },
    });
    dup = storeA.getState().session.active;
    if (dup.kind === 'duplicate') {
      expect(dup.calendarID).toBe('cal-2');
    }
    storeA.getState().dispatch({ type: 'dismiss' });

    // If the user explicitly picks a calendar before preferences settle, late settlement preserves their pick.
    storeA.getState().dispatch({
      type: 'syncContext',
      context: { preferencesSettled: false, defaultCalendarID: undefined },
    });
    storeA
      .getState()
      .dispatch({ type: 'openEvent', event: roEvent, snapshot: roSnap, startAction: 'duplicate' });
    storeA.getState().dispatch({ type: 'setDuplicateCalendar', calendarID: 'cal-1' });
    storeA.getState().dispatch({
      type: 'syncContext',
      context: { preferencesSettled: true, defaultCalendarID: 'cal-2' },
    });
    dup = storeA.getState().session.active;
    if (dup.kind === 'duplicate') {
      expect(dup.calendarID).toBe('cal-1');
    }
  });
});

const SENDER_PRIMARY: CalendarSenderIdentity = {
  id: 'id-primary',
  account_id: 'acc-1',
  email: 'me@example.test',
  display_name: 'Me',
  is_primary: true,
};

const SENDER_WORK: CalendarSenderIdentity = {
  id: 'id-work',
  account_id: 'acc-2',
  email: 'work@example.test',
  display_name: 'Work Me',
  is_primary: false,
};

const CAL_SYNCED_GOOGLE: CalendarResource = {
  id: 'cal-google',
  name: 'Google',
  color: '#ef4444',
  hidden: false,
  read_only: false,
  sync_connection_id: 'sync-google',
} as CalendarResource;

const CAL_SYNCED_CALDAV: CalendarResource = {
  id: 'cal-caldav',
  name: 'Fastmail',
  color: '#8b5cf6',
  hidden: false,
  read_only: false,
  sync_connection_id: 'sync-caldav',
} as CalendarResource;

const ACCOUNT_SMTP: CalendarMailAccount = {
  id: 'acc-1',
  email: 'me@example.test',
  has_smtp: true,
  state: 'connected',
};

const ACCOUNT_NO_SMTP: CalendarMailAccount = {
  id: 'acc-nosmtp',
  email: 'me@example.test',
  has_smtp: false,
  state: 'connected',
};

describe('event-session Sent Invitation lifecycle & invite mode (#1664)', () => {
  it('supports Event <-> Sent Invitation dynamic promotion/reversion, hidden self preservation, read-only guest lists, and Sending Identity selection', () => {
    const { storeA } = makeHarness({
      context: {
        senders: [SENDER_WORK, SENDER_PRIMARY],
        ownEmails: ['me@example.test', 'work@example.test'],
      },
    });

    // 1. Read-only guest lists hide self on solo Events and Sent Invitations, keep self with statusLabel on Received Invitations.
    const soloWithSelf = makeEvent({ id: 'evt-solo-self', etag: 'e1' });
    const soloWithSelfSnap = makeSnapshot({
      id: 'evt-solo-self',
      etag: 'e1',
      has_guests: false,
      organizer: 'me@example.test',
      attendees: ['me@example.test'],
      attendee_statuses: [{ email: 'me@example.test', is_self: true, status: 'accepted' }],
    });
    storeA
      .getState()
      .dispatch({ type: 'openEvent', event: soloWithSelf, snapshot: soloWithSelfSnap });
    expect(selectDetailsGuestList(storeA.getState().session)).toEqual({ kind: 'none' });

    // Promote solo Event -> Sent Invitation by adding an external guest via editor.
    storeA.getState().dispatch({ type: 'startDetailsAction', action: 'edit' });
    storeA.getState().dispatch({ type: 'expandToFullEditor' });
    storeA.getState().dispatch({
      type: 'updateEditorField',
      patch: { attendees: ['alice@example.org'], attendeeText: 'bob@example.org, me@example.test' },
    });
    expect(selectEditorNoSenderNotice(storeA.getState().session)).toBe(false);

    // Submitting enters `invite` mode with Invitation plan excluding self and defaulting to primary sender.
    expect(storeA.getState().dispatch({ type: 'submit' })).toEqual([]);
    const inviteActive = storeA.getState().session.active;
    expect(inviteActive.kind).toBe('invite');
    if (inviteActive.kind === 'invite') {
      expect(inviteActive.from).toBe('edit');
      const expectedPlan: InvitationPlan = {
        invite: ['alice@example.org', 'bob@example.org'],
        update: [],
        cancel: [],
      };
      expect(inviteActive.plan).toEqual(expectedPlan);
      expect(inviteActive.senderID).toBe('id-primary');
      expect(inviteActive.loadFailed).toBe(false);
    }
    expect(storeA.getState().session.focusCue?.target).toBe('send-button');

    // Back from invite restores the editor with edits intact.
    storeA.getState().dispatch({ type: 'dismiss', reason: 'cancel' });
    expect(storeA.getState().session.active.kind).toBe('editor');
    expect(storeA.getState().session.focusCue?.target).toBe('title');

    // Re-submit and Send: PATCH preserves hidden self ATTENDEE and includes send_invitations_from/to.
    storeA.getState().dispatch({ type: 'submit' });
    const sendIntents = storeA.getState().dispatch({ type: 'confirmInvite', send: true });
    expect(sendIntents).toEqual([
      {
        kind: 'patchEvent',
        opID: 1,
        eventID: 'evt-solo-self',
        etag: 'e1',
        body: { attendees: ['me@example.test', 'alice@example.org', 'bob@example.org'] },
        invitations: {
          from: 'id-primary',
          to: ['alice@example.org', 'bob@example.org'],
        },
      },
    ]);
    storeA.getState().dispatch({ type: 'settleMutation', settlement: { opID: 1, ok: true } });
    expect(storeA.getState().session.active.kind).toBe('idle');

    // 2. Sent Invitation read-only guest list hides self and shows external guests with statusLabel.
    const sentInv = makeEvent({ id: 'evt-sent-1', etag: 'e2', has_guests: true });
    const sentInvSnap = makeSnapshot({
      id: 'evt-sent-1',
      etag: 'e2',
      has_guests: true,
      organizer: 'me@example.test',
      attendees: ['me@example.test', 'alice@example.org', 'bob@example.org'],
      attendee_statuses: [
        { email: 'me@example.test', is_self: true, status: 'accepted' },
        { email: 'alice@example.org', is_self: false, status: 'accepted' },
        { email: 'bob@example.org', is_self: false, status: 'needs_action' },
      ],
    });
    storeA.getState().dispatch({ type: 'openEvent', event: sentInv, snapshot: sentInvSnap });
    expect(selectDetailsGuestList(storeA.getState().session)).toEqual({
      kind: 'statuses',
      items: [
        { email: 'alice@example.org', is_self: false, status: 'accepted', statusLabel: 'Accepted' },
        {
          email: 'bob@example.org',
          is_self: false,
          status: 'needs_action',
          statusLabel: 'Pending',
        },
      ],
    });

    // 3. Reversion (removing all external guests) preserves hidden self on PATCH and plans cancellations.
    storeA.getState().dispatch({ type: 'startDetailsAction', action: 'edit' });
    storeA.getState().dispatch({ type: 'expandToFullEditor' });
    storeA.getState().dispatch({ type: 'updateEditorField', patch: { attendees: [] } });
    storeA.getState().dispatch({ type: 'submit' });
    const revertInvite = storeA.getState().session.active;
    expect(revertInvite.kind).toBe('invite');
    if (revertInvite.kind === 'invite') {
      expect(revertInvite.plan).toEqual({
        invite: [],
        update: [],
        cancel: ['alice@example.org', 'bob@example.org'],
      });
    }
    // Choosing "Don't send" commits PATCH quietly (no invitations) while keeping hidden self.
    const quietIntents = storeA.getState().dispatch({ type: 'confirmInvite', send: false });
    expect(quietIntents).toEqual([
      {
        kind: 'patchEvent',
        opID: 2,
        eventID: 'evt-sent-1',
        etag: 'e2',
        body: { attendees: ['me@example.test'] },
      },
    ]);
    storeA.getState().dispatch({ type: 'settleMutation', settlement: { opID: 2, ok: true } });
    expect(storeA.getState().session.active.kind).toBe('idle');
  });

  it('handles create with multi-sender picker, non-noticed description edits, sendersFailed fallback, no-SMTP quiet save, and delete invite flow', () => {
    const { storeA } = makeHarness({
      context: {
        senders: [SENDER_WORK, SENDER_PRIMARY],
        ownEmails: ['me@example.test', 'work@example.test'],
      },
    });

    // 1. Create event with guest -> invite step lets user switch Sending Identity.
    storeA.getState().dispatch({ type: 'openNew' });
    storeA.getState().dispatch({ type: 'expandToFullEditor' });
    storeA.getState().dispatch({
      type: 'updateEditorField',
      patch: { summary: 'Kickoff', attendees: ['guest@example.org'] },
    });
    storeA.getState().dispatch({ type: 'submit' });
    expect(storeA.getState().session.active.kind).toBe('invite');
    expect(selectInviteViewInfo(storeA.getState().session)?.chosenSender).toBe('id-primary');

    storeA.getState().dispatch({ type: 'setInviteSender', senderID: 'id-work' });
    expect(selectInviteViewInfo(storeA.getState().session)?.chosenSender).toBe('id-work');

    const createIntents = storeA.getState().dispatch({ type: 'submit' });
    expect(createIntents).toHaveLength(1);
    expect(createIntents[0]).toMatchObject({
      kind: 'createEvent',
      invitations: { from: 'id-work', to: ['guest@example.org'] },
    });
    const createOpID = createIntents[0]?.kind === 'createEvent' ? createIntents[0].opID : -1;
    storeA
      .getState()
      .dispatch({ type: 'settleMutation', settlement: { opID: createOpID, ok: true } });

    // 2. Editing only description (not a noticed change) on a Sent Invitation saves directly without opening invite.
    const sentEvt = makeEvent({ id: 'evt-desc', etag: 'e-desc', has_guests: true });
    const sentSnap = makeSnapshot({
      id: 'evt-desc',
      etag: 'e-desc',
      has_guests: true,
      organizer: 'me@example.test',
      attendees: ['guest@example.org'],
    });
    storeA
      .getState()
      .dispatch({ type: 'openEdit', event: sentEvt, snapshot: sentSnap, preferQuickEdit: false });
    storeA
      .getState()
      .dispatch({ type: 'updateEditorField', patch: { description: 'Private notes' } });
    const descIntents = storeA.getState().dispatch({ type: 'submit' });
    expect(storeA.getState().session.active.kind).toBe('editor');
    expect(descIntents).toMatchObject([
      { kind: 'patchEvent', eventID: 'evt-desc', body: { description: 'Private notes' } },
    ]);
    const descOpID = descIntents[0]?.kind === 'patchEvent' ? descIntents[0].opID : -1;
    storeA
      .getState()
      .dispatch({ type: 'settleMutation', settlement: { opID: descOpID, ok: true } });

    // 3. sendersFailed opens invite in load-failure fallback (Send blocked, Don't send commits quietly).
    storeA.getState().dispatch({
      type: 'syncContext',
      context: { senders: undefined, sendersFailed: true },
    });
    storeA.getState().dispatch({ type: 'openNew' });
    storeA.getState().dispatch({ type: 'expandToFullEditor' });
    storeA.getState().dispatch({
      type: 'updateEditorField',
      patch: { summary: 'Fallback invite', attendees: ['guest@example.org'] },
    });
    storeA.getState().dispatch({ type: 'submit' });
    const failedInvite = storeA.getState().session.active;
    expect(failedInvite.kind).toBe('invite');
    if (failedInvite.kind === 'invite') {
      expect(failedInvite.loadFailed).toBe(true);
    }
    expect(selectInviteViewInfo(storeA.getState().session)).toEqual({
      usableSenders: undefined,
      chosenSender: '',
      loading: false,
      loadFailed: true,
    });
    // Send is blocked while loadFailed.
    expect(storeA.getState().dispatch({ type: 'confirmInvite', send: true })).toEqual([]);
    // Don't send commits quietly.
    const fallbackCreate = storeA.getState().dispatch({ type: 'confirmInvite', send: false });
    expect(fallbackCreate).toMatchObject([{ kind: 'createEvent' }]);
    expect(
      fallbackCreate[0]?.kind === 'createEvent' && fallbackCreate[0].invitations,
    ).toBeUndefined();
    const fbOpID = fallbackCreate[0]?.kind === 'createEvent' ? fallbackCreate[0].opID : -1;
    storeA.getState().dispatch({ type: 'settleMutation', settlement: { opID: fbOpID, ok: true } });

    // 4. No outbound SMTP Mail Account (senders: []): editor shows no-sender notice and saves quietly.
    storeA.getState().dispatch({
      type: 'syncContext',
      context: { senders: [], sendersFailed: false },
    });
    storeA.getState().dispatch({ type: 'openNew' });
    storeA.getState().dispatch({ type: 'expandToFullEditor' });
    storeA.getState().dispatch({
      type: 'updateEditorField',
      patch: { summary: 'Quiet invite', attendees: ['guest@example.org'] },
    });
    expect(selectEditorNoSenderNotice(storeA.getState().session)).toBe(true);
    const noSmtpIntents = storeA.getState().dispatch({ type: 'submit' });
    expect(storeA.getState().session.active.kind).toBe('editor');
    expect(noSmtpIntents).toMatchObject([{ kind: 'createEvent' }]);
    const noSmtpOpID = noSmtpIntents[0]?.kind === 'createEvent' ? noSmtpIntents[0].opID : -1;
    storeA
      .getState()
      .dispatch({ type: 'settleMutation', settlement: { opID: noSmtpOpID, ok: true } });

    // 5. Deleting a local Sent Invitation with following tasks prompts invite and forwards sendFrom/sendTo + followingTasksAction.
    storeA.getState().dispatch({
      type: 'syncContext',
      context: { senders: [SENDER_PRIMARY], sendersFailed: false },
    });
    const delSent = makeEvent({ id: 'evt-del-sent', etag: 'e-ds', has_guests: true });
    const delSentSnap = makeSnapshot({
      id: 'evt-del-sent',
      etag: 'e-ds',
      summary: 'Team lunch',
      has_guests: true,
      organizer: 'me@example.test',
      attendees: ['guest@example.org'],
      following_task_count: 2,
    });
    storeA.getState().dispatch({ type: 'openEvent', event: delSent, snapshot: delSentSnap });
    storeA.getState().dispatch({ type: 'startDetailsAction', action: 'delete' });
    expect(storeA.getState().session.active.kind).toBe('delete');

    storeA.getState().dispatch({ type: 'confirmDelete', followingTasksAction: 'delete' });
    const delInvite = storeA.getState().session.active;
    expect(delInvite.kind).toBe('invite');
    if (delInvite.kind === 'invite') {
      expect(delInvite.from).toBe('delete');
      expect(delInvite.plan).toEqual({ invite: [], update: [], cancel: ['guest@example.org'] });
      expect(delInvite.followingTasksAction).toBe('delete');
    }
    // Back returns to delete mode.
    storeA.getState().dispatch({ type: 'dismiss', reason: 'cancel' });
    expect(storeA.getState().session.active.kind).toBe('delete');

    // Confirm again and Send -> emits scheduleDelete with sendFrom/sendTo and followingTasksAction.
    storeA.getState().dispatch({ type: 'confirmDelete', followingTasksAction: 'delete' });
    const delSendIntents = storeA.getState().dispatch({ type: 'confirmInvite', send: true });
    expect(delSendIntents[0]).toEqual({
      kind: 'scheduleDelete',
      item: {
        id: 'evt-del-sent',
        etag: 'e-ds',
        title: 'Team lunch',
        sendFrom: 'id-primary',
        sendTo: ['guest@example.org'],
        followingTasksAction: 'delete',
      },
    });
    expect(storeA.getState().session.active.kind).toBe('idle');
  });

  it('supports quickEdit on a local Sent Invitation transitioning to invite and stepping back cleanly, plus preserves dirty draft on unmount from invite', () => {
    const { storeA } = makeHarness({
      context: {
        senders: [SENDER_PRIMARY],
        ownEmails: ['me@example.test'],
      },
    });

    const sentEvt = makeEvent({ id: 'evt-qe-sent', etag: 'e-qe', has_guests: true });
    const sentSnap = makeSnapshot({
      id: 'evt-qe-sent',
      etag: 'e-qe',
      summary: 'Standup',
      has_guests: true,
      organizer: 'me@example.test',
      attendees: ['me@example.test', 'guest@example.org'],
      attendee_statuses: [
        { email: 'me@example.test', is_self: true, status: 'accepted' },
        { email: 'guest@example.org', is_self: false, status: 'accepted' },
      ],
    });
    storeA.getState().dispatch({ type: 'openEdit', event: sentEvt, snapshot: sentSnap });
    expect(storeA.getState().session.active.kind).toBe('quickForm');
    storeA.getState().dispatch({ type: 'updateQuickField', patch: { summary: 'Standup (moved)' } });
    expect(storeA.getState().dispatch({ type: 'submit' })).toEqual([]);
    const inv = storeA.getState().session.active;
    expect(inv.kind).toBe('invite');
    if (inv.kind === 'invite') {
      expect(inv.from).toBe('edit');
      expect(inv.plan).toEqual({ invite: [], update: ['guest@example.org'], cancel: [] });
    }
    expect(hasDirtyDraft(storeA.getState().session)).toBe(true);

    // Pillar switch (unmountView) from invite preserves the underlying dirty quickEdit draft.
    storeA.getState().dispatch({ type: 'unmountView' });
    expect(storeA.getState().session.active.kind).toBe('idle');
    expect(storeA.getState().session.preservedDraft?.kind).toBe('quickForm');

    // Remount resumes quickEdit cleanly.
    storeA.getState().dispatch({ type: 'mountView' });
    expect(storeA.getState().session.active.kind).toBe('quickForm');
    storeA.getState().dispatch({ type: 'submit' });
    expect(storeA.getState().session.active.kind).toBe('invite');
    const sendIntents = storeA.getState().dispatch({ type: 'confirmInvite', send: true });
    expect(sendIntents).toMatchObject([
      {
        kind: 'patchEvent',
        eventID: 'evt-qe-sent',
        body: { summary: 'Standup (moved)' },
        invitations: { from: 'id-primary', to: ['guest@example.org'] },
      },
    ]);
    const opID = sendIntents[0]?.kind === 'patchEvent' ? sendIntents[0].opID : -1;
    storeA.getState().dispatch({ type: 'settleMutation', settlement: { opID, ok: true } });
    expect(storeA.getState().session.active.kind).toBe('idle');
    expect(hasDirtyDraft(storeA.getState().session)).toBe(false);
  });
});

describe('event-session local Sent Invitation grid-drag pre-flight & recurring scope notifications (#1664)', () => {
  it('waits in gridTimeChangePending for both full details and sending identities, then handles solo, Received, synced, sendersFailed, no-sender, organizer mismatch, Cancel, Don’t send, and Send', () => {
    const { storeA } = makeHarness({
      context: {
        calendars: [CAL_PRIMARY, CAL_WORK, CAL_SYNCED_GOOGLE],
        senders: undefined,
        sendersFailed: false,
      },
    });

    const sentEvent = makeEvent({
      id: 'evt-drag-sent',
      etag: 'etag-ds1',
      has_guests: true,
    });
    const sentSnap = makeSnapshot({
      id: 'evt-drag-sent',
      etag: 'etag-ds1',
      has_guests: true,
      organizer: 'me@example.test',
      attendees: ['me@example.test', 'guest@example.org'],
      attendee_statuses: [
        { email: 'me@example.test', is_self: true, status: 'accepted' },
        { email: 'guest@example.org', is_self: false, status: 'accepted' },
      ],
    });
    const moveChange = { kind: 'move' as const, start: '2027-03-16T12:00:00' };

    // 1. Waits for BOTH full details and senders before opening invite.
    expect(
      storeA.getState().dispatch({
        type: 'openGridTimeChange',
        event: sentEvent,
        timeChange: moveChange,
      }),
    ).toEqual([]);
    expect(storeA.getState().session.active.kind).toBe('gridTimeChangePending');

    // Concurrent drag is ignored while gridTimeChangePending is active.
    expect(
      storeA.getState().dispatch({
        type: 'openGridTimeChange',
        event: makeEvent({ id: 'evt-other', etag: 'e-o' }),
        timeChange: { kind: 'resize', end: '2027-03-16T13:00:00' },
      }),
    ).toEqual([]);
    expect(storeA.getState().session.active.kind).toBe('gridTimeChangePending');

    // Details arrive, but senders are still loading -> stays in gridTimeChangePending.
    expect(
      storeA.getState().dispatch({
        type: 'syncContext',
        context: { snapshot: sentSnap, detailsStatus: 'ready' },
      }),
    ).toEqual([]);
    expect(storeA.getState().session.active.kind).toBe('gridTimeChangePending');

    // Senders arrive -> transitions to invite with default primary sender.
    storeA.getState().dispatch({
      type: 'syncContext',
      context: { senders: [SENDER_WORK, SENDER_PRIMARY], ownEmails: ['me@example.test'] },
    });
    let active = storeA.getState().session.active;
    expect(active.kind).toBe('invite');
    if (active.kind === 'invite') {
      expect(active.from).toBe('gridTimeChange');
      expect(active.plan).toEqual({ invite: [], update: ['guest@example.org'], cancel: [] });
      expect(active.senderID).toBe('id-primary');
      expect(active.loadFailed).toBe(false);
    }

    // Cancel from non-recurring gridTimeChange invite returns cleanly to idle without saving.
    storeA.getState().dispatch({ type: 'dismiss', reason: 'cancel' });
    expect(storeA.getState().session.active.kind).toBe('idle');

    // 2. Non-recurring move -> Send emails reschedule updates and emits non-undo "Event moved · Update sent".
    storeA.getState().dispatch({
      type: 'openGridTimeChange',
      event: sentEvent,
      snapshot: sentSnap,
      timeChange: moveChange,
    });
    expect(storeA.getState().session.active.kind).toBe('invite');
    const sendMoveIntents = storeA.getState().dispatch({ type: 'confirmInvite', send: true });
    expect(sendMoveIntents).toEqual([
      {
        kind: 'commitGridTimeChange',
        opID: 1,
        selection: sentEvent,
        snapshot: sentSnap,
        timeChange: moveChange,
        invitations: { from: 'id-primary', to: ['guest@example.org'] },
      },
    ]);
    const sendMoveSettled = storeA.getState().dispatch({
      type: 'settleMutation',
      settlement: { opID: 1, ok: true, event: { ...sentSnap, etag: 'etag-ds2' } },
    });
    expect(sendMoveSettled).toContainEqual({
      kind: 'showToast',
      message: 'Event moved · Update sent',
    });
    // Non-undo: toast must have no `undo` action.
    const sendToast = sendMoveSettled.find((i) => i.kind === 'showToast');
    expect(sendToast?.kind === 'showToast' && sendToast.undo).toBeUndefined();
    expect(storeA.getState().session.active.kind).toBe('idle');

    // 3. Non-recurring resize -> Send emits non-undo "Event resized · Update sent".
    const resizeChange = { kind: 'resize' as const, end: '2027-03-16T12:30:00' };
    storeA.getState().dispatch({
      type: 'openGridTimeChange',
      event: sentEvent,
      snapshot: sentSnap,
      timeChange: resizeChange,
    });
    const sendResizeIntents = storeA.getState().dispatch({ type: 'confirmInvite', send: true });
    const resizeOpID =
      sendResizeIntents[0]?.kind === 'commitGridTimeChange' ? sendResizeIntents[0].opID : -1;
    const resizeSettled = storeA.getState().dispatch({
      type: 'settleMutation',
      settlement: { opID: resizeOpID, ok: true, event: { ...sentSnap, etag: 'etag-ds3' } },
    });
    expect(resizeSettled).toContainEqual({
      kind: 'showToast',
      message: 'Event resized · Update sent',
    });

    // 4. Non-recurring drag -> Don't send saves quietly with Undo toast (and Undo body has NO invitation params).
    storeA.getState().dispatch({
      type: 'openGridTimeChange',
      event: sentEvent,
      snapshot: sentSnap,
      timeChange: moveChange,
    });
    const dontSendIntents = storeA.getState().dispatch({ type: 'confirmInvite', send: false });
    expect(dontSendIntents[0]).toMatchObject({
      kind: 'commitGridTimeChange',
      selection: sentEvent,
      timeChange: moveChange,
    });
    expect(
      dontSendIntents[0]?.kind === 'commitGridTimeChange' && dontSendIntents[0].invitations,
    ).toBeUndefined();
    const dsOpID =
      dontSendIntents[0]?.kind === 'commitGridTimeChange' ? dontSendIntents[0].opID : -1;
    const dsSettled = storeA.getState().dispatch({
      type: 'settleMutation',
      settlement: { opID: dsOpID, ok: true, event: { ...sentSnap, etag: 'etag-ds4' } },
    });
    expect(dsSettled).toContainEqual({
      kind: 'showToast',
      message: 'Event moved',
      undo: {
        kind: 'revertGridTimeChange',
        action: 'move',
        eventID: 'evt-drag-sent',
        etag: 'etag-ds4',
        body: { start: '2027-03-16T10:00:00', end: '2027-03-16T11:00:00' },
      },
    });

    // 5. sendersFailed opens invite fallback (never misclassified as no-sender); Don't send saves with Undo.
    storeA.getState().dispatch({
      type: 'syncContext',
      context: { senders: undefined, sendersFailed: true },
    });
    storeA.getState().dispatch({
      type: 'openGridTimeChange',
      event: sentEvent,
      snapshot: sentSnap,
      timeChange: moveChange,
    });
    active = storeA.getState().session.active;
    expect(active.kind).toBe('invite');
    if (active.kind === 'invite') {
      expect(active.loadFailed).toBe(true);
      expect(active.senderID).toBe('');
    }
    expect(storeA.getState().dispatch({ type: 'confirmInvite', send: true })).toEqual([]);
    const fbDontSend = storeA.getState().dispatch({ type: 'confirmInvite', send: false });
    const fbOpID = fbDontSend[0]?.kind === 'commitGridTimeChange' ? fbDontSend[0].opID : -1;
    const fbSettled = storeA.getState().dispatch({
      type: 'settleMutation',
      settlement: { opID: fbOpID, ok: true, event: { ...sentSnap, etag: 'etag-ds5' } },
    });
    expect(fbSettled).toContainEqual({
      kind: 'showToast',
      message: 'Event moved',
      undo: {
        kind: 'revertGridTimeChange',
        action: 'move',
        eventID: 'evt-drag-sent',
        etag: 'etag-ds5',
        body: { start: '2027-03-16T10:00:00', end: '2027-03-16T11:00:00' },
      },
    });

    // 6a. No outbound SMTP Mail Account (`senders: []`): saves quietly without flickering invite + quiet notice + Undo.
    storeA.getState().dispatch({
      type: 'syncContext',
      context: { senders: [], sendersFailed: false },
    });
    const noSmtpIntents = storeA.getState().dispatch({
      type: 'openGridTimeChange',
      event: sentEvent,
      snapshot: sentSnap,
      timeChange: resizeChange,
    });
    expect(storeA.getState().session.active.kind).toBe('gridTimeChangePending');
    expect(noSmtpIntents).toHaveLength(1);
    const noSmtpOpID =
      noSmtpIntents[0]?.kind === 'commitGridTimeChange' ? noSmtpIntents[0].opID : -1;
    const noSmtpSettled = storeA.getState().dispatch({
      type: 'settleMutation',
      settlement: { opID: noSmtpOpID, ok: true, event: { ...sentSnap, etag: 'etag-ds6' } },
    });
    expect(noSmtpSettled).toContainEqual({
      kind: 'showToast',
      message: 'Event resized',
      detail: "Attendees weren't emailed.",
      undo: {
        kind: 'revertGridTimeChange',
        action: 'resize',
        eventID: 'evt-drag-sent',
        etag: 'etag-ds6',
        body: { end: '2027-03-16T11:00:00' },
      },
    });

    // 6b. Mismatched organizer (organizer matches none of the User's sending identities): saves quietly + notice + Undo.
    storeA.getState().dispatch({
      type: 'syncContext',
      context: {
        senders: [SENDER_WORK],
        ownEmails: ['me@example.test', 'work@example.test'],
        sendersFailed: false,
      },
    });
    const mismatchIntents = storeA.getState().dispatch({
      type: 'openGridTimeChange',
      event: sentEvent,
      snapshot: sentSnap,
      timeChange: moveChange,
    });
    expect(storeA.getState().session.active.kind).toBe('gridTimeChangePending');
    const mmOpID =
      mismatchIntents[0]?.kind === 'commitGridTimeChange' ? mismatchIntents[0].opID : -1;
    const mmSettled = storeA.getState().dispatch({
      type: 'settleMutation',
      settlement: { opID: mmOpID, ok: true, event: { ...sentSnap, etag: 'etag-ds7' } },
    });
    expect(mmSettled).toContainEqual({
      kind: 'showToast',
      message: 'Event moved',
      detail: "Attendees weren't emailed.",
      undo: {
        kind: 'revertGridTimeChange',
        action: 'move',
        eventID: 'evt-drag-sent',
        etag: 'etag-ds7',
        body: { start: '2027-03-16T10:00:00', end: '2027-03-16T11:00:00' },
      },
    });

    // 7. Solo event (confirmed on fetch) and Received Invitation commit directly with Undo (no modal, no detail).
    storeA.getState().dispatch({
      type: 'syncContext',
      context: { senders: [SENDER_PRIMARY], ownEmails: ['me@example.test'], sendersFailed: false },
    });
    const unknownEvent = makeEvent({ id: 'evt-unk-solo', etag: 'etag-us' });
    const soloSnap = makeSnapshot({
      id: 'evt-unk-solo',
      etag: 'etag-us',
      has_guests: false,
      attendees: ['me@example.test'],
      attendee_statuses: [{ email: 'me@example.test', is_self: true, status: 'accepted' }],
    });
    const soloIntents = storeA.getState().dispatch({
      type: 'openGridTimeChange',
      event: unknownEvent,
      snapshot: soloSnap,
      timeChange: moveChange,
    });
    const soloOpID = soloIntents[0]?.kind === 'commitGridTimeChange' ? soloIntents[0].opID : -1;
    const soloSettled = storeA.getState().dispatch({
      type: 'settleMutation',
      settlement: { opID: soloOpID, ok: true, event: { ...soloSnap, etag: 'etag-us2' } },
    });
    expect(soloSettled).toContainEqual({
      kind: 'showToast',
      message: 'Event moved',
      undo: {
        kind: 'revertGridTimeChange',
        action: 'move',
        eventID: 'evt-unk-solo',
        etag: 'etag-us2',
        body: { start: '2027-03-16T10:00:00', end: '2027-03-16T11:00:00' },
      },
    });

    const receivedEvent = makeEvent({ id: 'evt-rec-drag', etag: 'etag-rd', has_guests: true });
    const receivedSnap = makeSnapshot({
      id: 'evt-rec-drag',
      etag: 'etag-rd',
      has_guests: true,
      participation: 'accepted',
      organizer: 'external@example.org',
      attendees: ['me@example.test', 'other@example.org'],
      attendee_statuses: [
        { email: 'me@example.test', is_self: true, status: 'accepted' },
        { email: 'other@example.org', is_self: false, status: 'accepted' },
      ],
    });
    const recIntents = storeA.getState().dispatch({
      type: 'openGridTimeChange',
      event: receivedEvent,
      snapshot: receivedSnap,
      timeChange: moveChange,
    });
    expect(storeA.getState().session.active.kind).toBe('gridTimeChangePending');
    const recOpID = recIntents[0]?.kind === 'commitGridTimeChange' ? recIntents[0].opID : -1;
    const recSettled = storeA.getState().dispatch({
      type: 'settleMutation',
      settlement: { opID: recOpID, ok: true, event: { ...receivedSnap, etag: 'etag-rd2' } },
    });
    expect(recSettled).toContainEqual({
      kind: 'showToast',
      message: 'Event moved',
      undo: {
        kind: 'revertGridTimeChange',
        action: 'move',
        eventID: 'evt-rec-drag',
        etag: 'etag-rd2',
        body: { start: '2027-03-16T10:00:00', end: '2027-03-16T11:00:00' },
      },
    });
  });

  it('surfaces 412, 404, and DST pre-flight errors in gridTimeChangePending via error toast and returns to idle', () => {
    const { storeA } = makeHarness({
      context: {
        timezone: 'America/New_York',
        senders: [SENDER_PRIMARY],
        ownEmails: ['me@example.test'],
      },
    });

    // 1. 404 fetch error returns to idle with error toast.
    const missingEvt = makeEvent({ id: 'evt-404', etag: 'e-404', has_guests: true });
    storeA.getState().dispatch({
      type: 'openGridTimeChange',
      event: missingEvt,
      timeChange: { kind: 'move', start: '2027-03-16T12:00:00' },
    });
    const err404Intents = storeA.getState().dispatch({
      type: 'syncContext',
      context: {
        detailsStatus: 'error',
        detailsError: { status: 404, message: 'This event no longer exists.' },
      },
    });
    expect(storeA.getState().session.active.kind).toBe('idle');
    expect(err404Intents).toContainEqual({
      kind: 'showToast',
      message: 'This event no longer exists.',
      tone: 'error',
    });

    // 2. 412 stale ETag mismatch surfaces error toast + refetchEvent and returns to idle.
    const staleEvt = makeEvent({ id: 'evt-412', etag: 'etag-old', has_guests: true });
    const newerSnap = makeSnapshot({
      id: 'evt-412',
      etag: 'etag-new',
      has_guests: true,
      attendees: ['guest@example.org'],
    });
    const err412Intents = storeA.getState().dispatch({
      type: 'openGridTimeChange',
      event: staleEvt,
      snapshot: newerSnap,
      timeChange: { kind: 'move', start: '2027-03-16T12:00:00' },
    });
    expect(storeA.getState().session.active.kind).toBe('idle');
    expect(err412Intents).toContainEqual({
      kind: 'showToast',
      message: 'This event changed. Try again with its latest time.',
      tone: 'error',
    });
    expect(err412Intents).toContainEqual({ kind: 'refetchEvent', eventID: 'evt-412' });

    // 3. Up-front DST skipped wall-time validation (2027-03-14 02:30 in America/New_York) fails before opening invite.
    const dstEvt = makeEvent({
      id: 'evt-dst',
      etag: 'etag-dst',
      start: '2027-03-14T14:00:00Z',
      end: '2027-03-14T15:00:00Z',
      has_guests: true,
    });
    const dstSnap = makeSnapshot({
      id: 'evt-dst',
      etag: 'etag-dst',
      start: '2027-03-14T14:00:00Z',
      end: '2027-03-14T15:00:00Z',
      wall_start: '2027-03-14T10:00:00',
      wall_end: '2027-03-14T11:00:00',
      timezone: 'America/New_York',
      end_timezone: 'America/New_York',
      has_guests: true,
      organizer: 'me@example.test',
      attendees: ['guest@example.org'],
    });
    const dstIntents = storeA.getState().dispatch({
      type: 'openGridTimeChange',
      event: dstEvt,
      snapshot: dstSnap,
      timeChange: { kind: 'move', start: '2027-03-14T02:30:00' },
    });
    expect(storeA.getState().session.active.kind).toBe('idle');
    expect(dstIntents).toContainEqual({
      kind: 'showToast',
      message:
        'That time is skipped or repeats because of a clock change. Choose another time or use the event editor.',
      tone: 'error',
    });
  });

  it('evaluates per-scope guests and organizer in recurring editScope before editScope -> invite (Back returns to editScope) and emits non-undo toasts', () => {
    const { storeA } = makeHarness({
      context: {
        senders: [SENDER_PRIMARY],
        ownEmails: ['me@example.test'],
      },
    });

    // Series master has series-guest@example.org, while this occurrence override removed guests (attendees: []).
    const recEvt = makeEvent({
      id: 'evt-rec-scope-guests',
      etag: 'etag-rsg',
      recurring: true,
      recurrence_id: '2027-03-16T10:00:00Z',
      occurrence_details: {
        wall_start: '2027-03-16T10:00:00',
        wall_end: '2027-03-16T11:00:00',
        timezone: 'UTC',
        end_timezone: 'UTC',
        availability: 'busy',
        attendees: [],
        alarm_offsets: [],
        other_alarms: 0,
      },
    });
    const recSnap = makeSnapshot({
      id: 'evt-rec-scope-guests',
      etag: 'etag-rsg',
      recurring: true,
      recurrence: { frequency: 'weekly' },
      has_guests: true,
      organizer: 'me@example.test',
      attendees: ['me@example.test', 'series-guest@example.org'],
      attendee_statuses: [
        { email: 'me@example.test', is_self: true, status: 'accepted' },
        { email: 'series-guest@example.org', is_self: false, status: 'accepted' },
      ],
    });
    const moveChange = { kind: 'move' as const, start: '2027-03-16T13:00:00' };

    // 1. Open recurring drag without snapshot, populate snapshot via syncContext.
    storeA.getState().dispatch({
      type: 'openGridTimeChange',
      event: recEvt,
      timeChange: moveChange,
    });
    expect(storeA.getState().session.active.kind).toBe('editScope');
    storeA.getState().dispatch({
      type: 'syncContext',
      context: { snapshot: recSnap, detailsStatus: 'ready' },
    });

    // Choosing 'occurrence' (0 guests on override) skips invite and emits plain non-undo "Event moved".
    const occIntents = storeA.getState().dispatch({ type: 'submit' });
    expect(occIntents).toMatchObject([{ kind: 'commitGridTimeChange', scope: 'occurrence' }]);
    const occOpID = occIntents[0]?.kind === 'commitGridTimeChange' ? occIntents[0].opID : -1;
    const occSettled = storeA.getState().dispatch({
      type: 'settleMutation',
      settlement: { opID: occOpID, ok: true },
    });
    expect(occSettled).toContainEqual({ kind: 'showToast', message: 'Event moved' });
    const occToast = occSettled.find((i) => i.kind === 'showToast');
    expect(occToast?.kind === 'showToast' && occToast.undo).toBeUndefined();

    // 2. Choosing 'series' evaluates series master guests -> editScope -> invite -> Back -> editScope -> Send.
    storeA.getState().dispatch({
      type: 'openGridTimeChange',
      event: recEvt,
      snapshot: recSnap,
      timeChange: moveChange,
    });
    storeA.getState().dispatch({ type: 'setEditScope', scope: 'series' });
    expect(storeA.getState().dispatch({ type: 'submit' })).toEqual([]);
    const inv = storeA.getState().session.active;
    expect(inv.kind).toBe('invite');
    if (inv.kind === 'invite') {
      expect(inv.from).toBe('gridTimeChange');
      expect(inv.plan).toEqual({
        invite: [],
        update: ['series-guest@example.org'],
        cancel: [],
      });
    }

    // Back returns to editScope with scope preserved.
    storeA.getState().dispatch({ type: 'dismiss', reason: 'cancel' });
    const backScope = storeA.getState().session.active;
    expect(backScope.kind).toBe('editScope');
    if (backScope.kind === 'editScope') {
      expect(backScope.scope).toBe('series');
    }

    // Re-submit -> Send emits non-undo "Event moved · Update sent".
    storeA.getState().dispatch({ type: 'submit' });
    const sendRec = storeA.getState().dispatch({ type: 'confirmInvite', send: true });
    expect(sendRec).toMatchObject([
      {
        kind: 'commitGridTimeChange',
        scope: 'series',
        invitations: { from: 'id-primary', to: ['series-guest@example.org'] },
      },
    ]);
    const sendRecOpID = sendRec[0]?.kind === 'commitGridTimeChange' ? sendRec[0].opID : -1;
    const sendRecSettled = storeA.getState().dispatch({
      type: 'settleMutation',
      settlement: { opID: sendRecOpID, ok: true },
    });
    expect(sendRecSettled).toContainEqual({
      kind: 'showToast',
      message: 'Event moved · Update sent',
    });

    // 3. Don't send on recurring invite emits plain non-undo "Event resized".
    const resizeChange = { kind: 'resize' as const, end: '2027-03-16T12:00:00' };
    storeA.getState().dispatch({
      type: 'openGridTimeChange',
      event: recEvt,
      snapshot: recSnap,
      timeChange: resizeChange,
    });
    storeA.getState().dispatch({ type: 'setEditScope', scope: 'series' });
    storeA.getState().dispatch({ type: 'submit' });
    const dsRec = storeA.getState().dispatch({ type: 'confirmInvite', send: false });
    const dsRecOpID = dsRec[0]?.kind === 'commitGridTimeChange' ? dsRec[0].opID : -1;
    const dsRecSettled = storeA.getState().dispatch({
      type: 'settleMutation',
      settlement: { opID: dsRecOpID, ok: true },
    });
    expect(dsRecSettled).toContainEqual({ kind: 'showToast', message: 'Event resized' });
    const dsRecToast = dsRecSettled.find((i) => i.kind === 'showToast');
    expect(dsRecToast?.kind === 'showToast' && dsRecToast.undo).toBeUndefined();

    // 4. Recurring local Sent Invitation with no usable sender saves quietly with non-undo "Attendees weren't emailed." detail.
    storeA.getState().dispatch({ type: 'syncContext', context: { senders: [] } });
    storeA.getState().dispatch({
      type: 'openGridTimeChange',
      event: recEvt,
      snapshot: recSnap,
      timeChange: moveChange,
    });
    storeA.getState().dispatch({ type: 'setEditScope', scope: 'series' });
    const noSenderRec = storeA.getState().dispatch({ type: 'submit' });
    expect(storeA.getState().session.active.kind).toBe('editScope');
    const nsRecOpID = noSenderRec[0]?.kind === 'commitGridTimeChange' ? noSenderRec[0].opID : -1;
    const nsRecSettled = storeA.getState().dispatch({
      type: 'settleMutation',
      settlement: { opID: nsRecOpID, ok: true },
    });
    expect(nsRecSettled).toContainEqual({
      kind: 'showToast',
      message: 'Event moved',
      detail: "Attendees weren't emailed.",
    });
    const nsRecToast = nsRecSettled.find((i) => i.kind === 'showToast');
    expect(nsRecToast?.kind === 'showToast' && nsRecToast.undo).toBeUndefined();
  });
});

describe('event-session Received Invitation RSVP, Propose new time, and Outlook-style decline workflows (#1664)', () => {
  it('handles details inline Edit RSVP, Propose new time (dirty flag, Escape-closes-form-first, focusCue return, Time proposal sent., 412 conflict), and 2-way respondScope', () => {
    const { storeA } = makeHarness({
      context: {
        ownEmails: ['me@example.test'],
        accounts: [ACCOUNT_SMTP],
        identities: [SENDER_PRIMARY],
      },
    });

    const recInvite = makeEvent({
      id: 'evt-rsvp-1',
      etag: 'etag-r1',
      summary: 'Partner Sync',
      recurring: true,
      recurrence_id: '2027-03-16T10:00:00Z',
    });
    const recSnap = makeSnapshot({
      id: 'evt-rsvp-1',
      etag: 'etag-r1',
      summary: 'Partner Sync',
      recurring: true,
      recurrence: { frequency: 'weekly' },
      organizer: 'partner@example.org',
      participation: 'needs_action',
      can_counter: true,
      attendees: ['me@example.test', 'other@example.org'],
      attendee_statuses: [
        { email: 'me@example.test', is_self: true, status: 'needs_action' },
        { email: 'other@example.org', is_self: false, status: 'accepted' },
      ],
    });

    storeA.getState().dispatch({ type: 'openEvent', event: recInvite, snapshot: recSnap });

    // Read-only guest list on Received Invitation keeps self with statusLabel!
    expect(selectDetailsGuestList(storeA.getState().session)).toEqual({
      kind: 'statuses',
      items: [
        { email: 'me@example.test', is_self: true, status: 'needs_action', statusLabel: 'Pending' },
        { email: 'other@example.org', is_self: false, status: 'accepted', statusLabel: 'Accepted' },
      ],
    });
    expect(selectDetailsRSVPInfo(storeA.getState().session)).toEqual({
      showInvitationResponse: true,
      asksScope: true,
      showCounterForm: false,
    });

    // 1. Propose new time: open form, mark dirty, Escape closes form FIRST (staying in details) and returns focusCue.
    storeA.getState().dispatch({ type: 'setDetailsProposingCounter', open: true });
    storeA.getState().dispatch({ type: 'setDetailsCounterDirty', dirty: true });
    let details = storeA.getState().session.active;
    expect(details.kind === 'details' && details.proposingCounter).toBe(true);
    expect(details.kind === 'details' && details.counterDirty).toBe(true);
    expect(selectDetailsRSVPInfo(storeA.getState().session)?.showCounterForm).toBe(true);

    // First Escape closes counter form only, returning focus to Propose new time button.
    storeA.getState().dispatch({ type: 'dismiss', reason: 'escape-key' });
    details = storeA.getState().session.active;
    expect(details.kind).toBe('details');
    if (details.kind === 'details') {
      expect(details.proposingCounter).toBe(false);
      expect(details.counterDirty).toBe(false);
    }
    expect(storeA.getState().session.focusCue?.target).toBe('propose-counter-button');

    // 2. Propose new time 412 conflict handling -> keeps form open, emits refetchEvent, rebases ETag on sync, succeeds with "Time proposal sent.".
    storeA.getState().dispatch({ type: 'setDetailsProposingCounter', open: true });
    const counterPayload = {
      start: '2027-03-16T14:00:00',
      end: '2027-03-16T15:00:00',
      all_day: false,
      timezone: 'UTC',
      status: 'tentative' as const,
      comment: 'Afternoon works better',
      calendar_id: 'cal-1',
      recurrence_id: '2027-03-16T10:00:00Z',
    };
    const counterIntents = storeA.getState().dispatch({
      type: 'submitCounterProposal',
      payload: counterPayload,
    });
    expect(counterIntents).toEqual([
      {
        kind: 'proposeNewTime',
        opID: 1,
        eventID: 'evt-rsvp-1',
        etag: 'etag-r1',
        body: {
          start: '2027-03-16T14:00:00',
          end: '2027-03-16T15:00:00',
          all_day: false,
          timezone: 'UTC',
          status: 'tentative',
          comment: 'Afternoon works better',
          recurrence_id: '2027-03-16T10:00:00Z',
        },
      },
    ]);
    // proposeNewTime must NOT create a retryKey (If-Match only).
    expect(storeA.getState().session.retryKeys).toEqual({});

    const counter412 = storeA.getState().dispatch({
      type: 'settleMutation',
      settlement: { opID: 1, ok: false, status: 412, message: 'This event changed.' },
    });
    expect(counter412).toContainEqual({
      kind: 'refetchEvent',
      eventID: 'evt-rsvp-1',
      recurrenceID: '2027-03-16T10:00:00Z',
    });
    details = storeA.getState().session.active;
    expect(details.kind === 'details' && details.proposingCounter).toBe(true);
    expect(details.kind === 'details' && details.conflictStale).toBe(true);
    expect(storeA.getState().session.focusCue?.target).toBe('error');

    // Refetched snapshot updates ETag; retry succeeds -> "Time proposal sent." + focus returns to Propose new time button.
    const recSnap2 = makeSnapshot({ ...recSnap, etag: 'etag-r2' });
    storeA.getState().dispatch({ type: 'syncContext', context: { snapshot: recSnap2 } });
    // Note: update selection ETag matches fresh snapshot after reload or test non-recurring counter:
    const nonRecCounterEvt = makeEvent({ id: 'evt-cnt', etag: 'etag-c1' });
    const nonRecCounterSnap1 = makeSnapshot({
      id: 'evt-cnt',
      etag: 'etag-c1',
      organizer: 'partner@example.org',
      participation: 'needs_action',
      can_counter: true,
    });
    const nonRecCounterSnap2 = makeSnapshot({ ...nonRecCounterSnap1, etag: 'etag-c2' });
    storeA
      .getState()
      .dispatch({ type: 'openEvent', event: nonRecCounterEvt, snapshot: nonRecCounterSnap1 });
    storeA.getState().dispatch({ type: 'setDetailsProposingCounter', open: true });
    const c1 = storeA
      .getState()
      .dispatch({ type: 'submitCounterProposal', payload: counterPayload });
    const c1Op = c1[0]?.kind === 'proposeNewTime' ? c1[0].opID : -1;
    storeA.getState().dispatch({
      type: 'settleMutation',
      settlement: { opID: c1Op, ok: false, status: 412, message: 'Stale' },
    });
    storeA.getState().dispatch({ type: 'syncContext', context: { snapshot: nonRecCounterSnap2 } });
    const c2 = storeA
      .getState()
      .dispatch({ type: 'submitCounterProposal', payload: counterPayload });
    expect(c2[0]).toMatchObject({ kind: 'proposeNewTime', etag: 'etag-c2' });
    const c2Op = c2[0]?.kind === 'proposeNewTime' ? c2[0].opID : -1;
    storeA.getState().dispatch({
      type: 'settleMutation',
      settlement: {
        opID: c2Op,
        ok: true,
        event: { ...nonRecCounterSnap2, participation: 'tentative' },
      },
    });
    details = storeA.getState().session.active;
    expect(details.kind).toBe('details');
    if (details.kind === 'details') {
      expect(details.proposingCounter).toBe(false);
      expect(details.counterStatus).toBe('Time proposal sent.');
      expect(details.snapshot?.participation).toBe('tentative');
    }
    expect(storeA.getState().session.focusCue?.target).toBe('propose-counter-button');

    // 3. 2-way respondScope for recurring Accept/Maybe, retryKey reuse on failure, cleared on success, inline Edit RSVP.
    storeA.getState().dispatch({ type: 'openEvent', event: recInvite, snapshot: recSnap });
    storeA.getState().dispatch({ type: 'respondToInvitation', status: 'accepted' });
    const rs = storeA.getState().session.active;
    expect(rs.kind).toBe('respondScope');
    if (rs.kind === 'respondScope') {
      expect(rs.status).toBe('accepted');
    }
    expect(storeA.getState().session.focusCue?.target).toBe('this-event-only-button');

    // Dismiss respondScope returns to details focusing edit-rsvp-button.
    storeA.getState().dispatch({ type: 'dismiss', reason: 'cancel' });
    expect(storeA.getState().session.active.kind).toBe('details');
    expect(storeA.getState().session.focusCue?.target).toBe('edit-rsvp-button');

    // Re-open respondScope, pick 'occurrence', fail transiently, retry reuses exact same retryKey, succeed clears retryKey.
    storeA.getState().dispatch({ type: 'respondToInvitation', status: 'tentative' });
    const rsvp1 = storeA.getState().dispatch({ type: 'confirmRespondScope', scope: 'occurrence' });
    expect(rsvp1).toMatchObject([
      {
        kind: 'respondToInvitation',
        eventID: 'evt-rsvp-1',
        status: 'tentative',
        scope: 'occurrence',
        recurrenceID: '2027-03-16T10:00:00Z',
        body: { status: 'tentative', scope: 'occurrence', recurrence_id: '2027-03-16T10:00:00Z' },
      },
    ]);
    const key1 = rsvp1[0]?.kind === 'respondToInvitation' ? rsvp1[0].idempotencyKey : '';
    const op1 = rsvp1[0]?.kind === 'respondToInvitation' ? rsvp1[0].opID : -1;
    storeA.getState().dispatch({
      type: 'settleMutation',
      settlement: { opID: op1, ok: false, message: 'Network timeout' },
    });
    expect(storeA.getState().session.active.kind).toBe('respondScope');

    const rsvp2 = storeA.getState().dispatch({ type: 'confirmRespondScope', scope: 'occurrence' });
    expect(rsvp2[0]?.kind === 'respondToInvitation' && rsvp2[0].idempotencyKey).toBe(key1);
    const op2 = rsvp2[0]?.kind === 'respondToInvitation' ? rsvp2[0].opID : -1;
    storeA.getState().dispatch({
      type: 'settleMutation',
      settlement: {
        opID: op2,
        ok: true,
        event: { ...recSnap, participation: 'tentative' },
      },
    });
    expect(storeA.getState().session.active.kind).toBe('details');
    expect(storeA.getState().session.focusCue?.target).toBe('edit-rsvp-button');
    expect(storeA.getState().session.retryKeys.respond).toBeUndefined();

    // Inline Edit RSVP toggle closes counter form and submits with explicit inlineScope ('series').
    storeA.getState().dispatch({ type: 'setDetailsProposingCounter', open: true });
    storeA.getState().dispatch({ type: 'toggleDetailsEditRSVP' });
    details = storeA.getState().session.active;
    if (details.kind === 'details') {
      expect(details.editingRSVP).toBe(true);
      expect(details.proposingCounter).toBe(false);
    }
    storeA.getState().dispatch({ type: 'setDetailsInlineScope', scope: 'series' });
    const inlineResp = storeA.getState().dispatch({
      type: 'respondToInvitation',
      status: 'accepted',
      scope: 'series',
    });
    expect(inlineResp[0]).toMatchObject({
      kind: 'respondToInvitation',
      status: 'accepted',
      scope: 'series',
      body: { status: 'accepted', scope: 'series' },
    });
    expect(inlineResp[0]?.kind === 'respondToInvitation' && inlineResp[0].idempotencyKey).not.toBe(
      key1,
    );
  });

  it('handles Outlook-style decline (RSVP & Delete origins, 2-scope recurring + late seriesParticipation, following tasks, local no-SMTP guard, retryKey reuse, and preservedDraft safety)', () => {
    const { storeA } = makeHarness({
      context: {
        calendars: [CAL_PRIMARY, CAL_SYNCED_CALDAV],
        syncConnections: [{ id: 'sync-caldav', kind: 'caldav' }],
        ownEmails: ['me@example.test'],
        accounts: [ACCOUNT_NO_SMTP],
        identities: [{ ...SENDER_PRIMARY, account_id: 'acc-nosmtp' }],
      },
    });

    // 1. Local no-SMTP guard disables notify choices with clear reason while allowing silent decline.
    const localRec = makeEvent({ id: 'evt-loc-dec', etag: 'e-ld1', summary: 'Vendor pitch' });
    const localRecSnap = makeSnapshot({
      id: 'evt-loc-dec',
      etag: 'e-ld1',
      summary: 'Vendor pitch',
      organizer: 'vendor@example.org',
      participation: 'accepted',
      attendees: ['me@example.test'],
      attendee_statuses: [{ email: 'me@example.test', is_self: true, status: 'accepted' }],
      following_task_count: 2,
    });
    storeA.getState().dispatch({ type: 'openEvent', event: localRec, snapshot: localRecSnap });
    storeA.getState().dispatch({ type: 'startDetailsAction', action: 'delete' });
    expect(storeA.getState().session.active.kind).toBe('decline');
    const noSmtpCap = selectDeclineCapabilities(storeA.getState().session);
    expect(noSmtpCap?.canNotify).toBe(false);
    expect(noSmtpCap?.disabledReason).toContain('Set up sending for me@example.test');
    expect(noSmtpCap?.showFollowingTasks).toBe(true);
    expect(noSmtpCap?.followingTaskCount).toBe(2);

    // Attempting notify: true is blocked by the local no-SMTP guard.
    expect(storeA.getState().dispatch({ type: 'confirmDecline', notify: true })).toEqual([]);
    // Silent decline (notify: false) with followingTasksAction='delete' succeeds.
    storeA.getState().dispatch({ type: 'setDeclineFollowingTasks', action: 'delete' });
    const silentDel = storeA.getState().dispatch({ type: 'confirmDecline', notify: false });
    expect(silentDel).toMatchObject([
      {
        kind: 'declineOnDelete',
        item: {
          id: 'evt-loc-dec',
          etag: 'e-ld1',
          followingTasksAction: 'delete',
          decline: { notify: false },
        },
      },
    ]);
    const sdOp = silentDel[0]?.kind === 'declineOnDelete' ? silentDel[0].opID : -1;
    storeA.getState().dispatch({ type: 'settleMutation', settlement: { opID: sdOp, ok: true } });
    expect(storeA.getState().session.active.kind).toBe('idle');
    expect(storeA.getState().session.retryKeys.declineOnDelete).toBeUndefined();

    // 2. Late `seriesParticipation` updates switch delete <-> decline cleanly on recurring Received Invitations.
    storeA.getState().dispatch({
      type: 'syncContext',
      context: {
        accounts: [ACCOUNT_SMTP],
        identities: [SENDER_PRIMARY],
        seriesParticipation: undefined,
      },
    });
    const recOcc = makeEvent({
      id: 'evt-rec-dec',
      etag: 'e-rd1',
      recurring: true,
      recurrence_id: '2027-03-16T10:00:00Z',
    });
    const declinedOccSnap = makeSnapshot({
      id: 'evt-rec-dec',
      etag: 'e-rd1',
      recurring: true,
      recurrence: { frequency: 'weekly' },
      organizer: 'boss@example.org',
      participation: 'declined',
      attendees: ['me@example.test'],
      attendee_statuses: [{ email: 'me@example.test', is_self: true, status: 'declined' }],
    });
    storeA.getState().dispatch({ type: 'openEvent', event: recOcc, snapshot: declinedOccSnap });
    // Already-declined recurring occurrence opens `delete` (not `decline`).
    storeA.getState().dispatch({ type: 'startDetailsAction', action: 'delete' });
    expect(storeA.getState().session.active.kind).toBe('delete');

    // Switching scope to 'series' while seriesParticipation is still undefined switches to `decline` (never drops a non-declined series).
    storeA.getState().dispatch({ type: 'setDeleteScope', scope: 'series' });
    expect(storeA.getState().session.active.kind).toBe('decline');

    // Late arrival of seriesParticipation='declined' flips back to `delete` (scope='series')!
    storeA.getState().dispatch({
      type: 'syncContext',
      context: { seriesParticipation: 'declined' },
    });
    const flippedDel = storeA.getState().session.active;
    expect(flippedDel.kind).toBe('delete');
    if (flippedDel.kind === 'delete') {
      expect(flippedDel.scope).toBe('series');
    }

    // Conversely, if seriesParticipation arrives as 'accepted', it transitions to `decline` (scope='series').
    storeA.getState().dispatch({
      type: 'syncContext',
      context: { seriesParticipation: 'accepted' },
    });
    expect(storeA.getState().session.active.kind).toBe('decline');
    storeA.getState().dispatch({ type: 'dismiss', reason: 'close-button' });

    // 3. Failed decline keeps preservedDraft intact, retains typed note & retryKey; succeeding clears preservedDraft scope-aware!
    const occ1 = makeEvent({
      id: 'evt-series-p',
      etag: 'e-sp1',
      recurring: true,
      recurrence_id: '2027-03-16T10:00:00Z',
    });
    const occ2 = makeEvent({
      id: 'evt-series-p',
      etag: 'e-sp1',
      recurring: true,
      recurrence_id: '2027-03-23T10:00:00Z',
    });
    const seriesSnap = makeSnapshot({
      id: 'evt-series-p',
      etag: 'e-sp1',
      recurring: true,
      recurrence: { frequency: 'weekly' },
      organizer: 'lead@example.org',
      participation: 'accepted',
      attendees: ['me@example.test'],
      attendee_statuses: [{ email: 'me@example.test', is_self: true, status: 'accepted' }],
    });

    // Hold a dirty preservedDraft on occurrence 1.
    storeA.getState().dispatch({
      type: 'openEdit',
      event: occ1,
      snapshot: seriesSnap,
      scope: 'occurrence',
      preferQuickEdit: false,
    });
    storeA.getState().dispatch({ type: 'updateEditorField', patch: { summary: 'Draft on occ 1' } });
    storeA.getState().dispatch({ type: 'unmountView' });
    expect(storeA.getState().session.preservedDraft?.selection).toEqual(occ1);

    // Open occurrence 2 and decline via RSVP with a note; first attempt fails transiently!
    storeA.getState().dispatch({ type: 'openEvent', event: occ2, snapshot: seriesSnap });
    storeA.getState().dispatch({ type: 'startDecline' });
    storeA.getState().dispatch({ type: 'toggleDeclineNote', open: true });
    expect(storeA.getState().session.focusCue?.target).toBe('decline-note');
    storeA.getState().dispatch({ type: 'setDeclineNote', note: 'Out of office' });

    const decFail1 = storeA.getState().dispatch({ type: 'submit' });
    expect(decFail1[0]).toMatchObject({
      kind: 'respondToInvitation',
      status: 'declined',
      scope: 'occurrence',
      recurrenceID: '2027-03-23T10:00:00Z',
      body: {
        status: 'declined',
        scope: 'occurrence',
        recurrence_id: '2027-03-23T10:00:00Z',
        notify: true,
        comment: 'Out of office',
      },
    });
    const decKey = decFail1[0]?.kind === 'respondToInvitation' ? decFail1[0].idempotencyKey : '';
    const decOp1 = decFail1[0]?.kind === 'respondToInvitation' ? decFail1[0].opID : -1;
    storeA.getState().dispatch({
      type: 'settleMutation',
      settlement: { opID: decOp1, ok: false, message: 'SMTP unavailable' },
    });

    // On failure: decline dialog & note stay open, retryKey is retained, and preservedDraft is STILL intact!
    const failedDecline = storeA.getState().session.active;
    expect(failedDecline.kind).toBe('decline');
    if (failedDecline.kind === 'decline') {
      expect(failedDecline.note).toBe('Out of office');
      expect(failedDecline.error).toBe('SMTP unavailable');
    }
    expect(storeA.getState().session.preservedDraft?.selection).toEqual(occ1);

    // Retry reuses the exact same retryKey; succeeding on occ2 leaves preservedDraft on occ1 intact (scope-aware!).
    const decRetry = storeA.getState().dispatch({ type: 'submit' });
    expect(decRetry[0]?.kind === 'respondToInvitation' && decRetry[0].idempotencyKey).toBe(decKey);
    const decOp2 = decRetry[0]?.kind === 'respondToInvitation' ? decRetry[0].opID : -1;
    storeA.getState().dispatch({ type: 'settleMutation', settlement: { opID: decOp2, ok: true } });
    // Auto-resumes preservedDraft on occ1 because declining occ2 did NOT cover occ1!
    expect(storeA.getState().session.active.kind).toBe('editor');
    expect(storeA.getState().session.retryKeys.respond).toBeUndefined();

    // Now stash occ1 draft again and decline the WHOLE SERIES -> clears preservedDraft on occ1!
    storeA.getState().dispatch({ type: 'unmountView' });
    expect(storeA.getState().session.preservedDraft?.selection).toEqual(occ1);
    storeA.getState().dispatch({ type: 'openEvent', event: occ2, snapshot: seriesSnap });
    storeA.getState().dispatch({ type: 'startDecline', scope: 'series' });
    const seriesDec = storeA.getState().dispatch({ type: 'confirmDecline', notify: false });
    const seriesDecOp = seriesDec[0]?.kind === 'respondToInvitation' ? seriesDec[0].opID : -1;
    storeA
      .getState()
      .dispatch({ type: 'settleMutation', settlement: { opID: seriesDecOp, ok: true } });
    expect(storeA.getState().session.preservedDraft).toBeNull();
    expect(storeA.getState().session.active.kind).toBe('idle');

    // 4. Synced CalDAV invite always allows notify choices and flags isCalDAVSynced=true.
    const caldavEvt = makeEvent({
      id: 'evt-caldav',
      etag: 'e-cd1',
      calendar_id: 'cal-caldav',
    });
    const caldavSnap = makeSnapshot({
      id: 'evt-caldav',
      etag: 'e-cd1',
      calendar_id: 'cal-caldav',
      organizer: 'ext@example.org',
      participation: 'accepted',
    });
    storeA.getState().dispatch({
      type: 'syncContext',
      context: { accounts: [ACCOUNT_NO_SMTP], identities: [] },
    });
    storeA.getState().dispatch({ type: 'openEvent', event: caldavEvt, snapshot: caldavSnap });
    storeA.getState().dispatch({ type: 'startDecline' });
    const caldavCap = selectDeclineCapabilities(storeA.getState().session);
    expect(caldavCap?.canNotify).toBe(true);
    expect(caldavCap?.isCalDAVSynced).toBe(true);
  });
});

describe('event-session invitation & decline Phone look Back cases (#1664)', () => {
  it('handles direct decline close, details-opened decline/respondScope return, invite step-back, non-recurring drag invite close, and auto-save -> invite confirmation handoff', () => {
    const { storeA } = makeHarness({
      context: {
        isPhone: true,
        senders: [SENDER_PRIMARY],
        ownEmails: ['me@example.test'],
        accounts: [ACCOUNT_SMTP],
        identities: [SENDER_PRIMARY],
      },
    });

    // 1. Direct-opened decline (`startAction === 'delete'`) closes cleanly to idle on Phone Back.
    const recEvt = makeEvent({ id: 'evt-p-dec', etag: 'e-pd' });
    const recSnap = makeSnapshot({
      id: 'evt-p-dec',
      etag: 'e-pd',
      organizer: 'ext@example.org',
      participation: 'accepted',
    });
    storeA.getState().dispatch({
      type: 'openEvent',
      event: recEvt,
      snapshot: recSnap,
      startAction: 'delete',
    });
    expect(storeA.getState().session.active.kind).toBe('decline');
    storeA.getState().dispatch({ type: 'phoneBack' });
    expect(storeA.getState().session.active.kind).toBe('idle');

    // 2. Details-opened decline (`origin: 'rsvp'` and `origin: 'delete'`) returns to details with exact focusCue.
    storeA.getState().dispatch({ type: 'openEvent', event: recEvt, snapshot: recSnap });
    storeA.getState().dispatch({ type: 'startDecline' });
    storeA.getState().dispatch({ type: 'phoneBack' });
    expect(storeA.getState().session.active.kind).toBe('details');
    expect(storeA.getState().session.focusCue?.target).toBe('edit-rsvp-button');

    storeA.getState().dispatch({ type: 'startDetailsAction', action: 'delete' });
    expect(storeA.getState().session.active.kind).toBe('decline');
    storeA.getState().dispatch({ type: 'phoneBack' });
    expect(storeA.getState().session.active.kind).toBe('details');
    expect(storeA.getState().session.focusCue?.target).toBe('delete-button');

    // 3. respondScope returns to details focusing edit-rsvp-button.
    const recSeriesEvt = makeEvent({
      id: 'evt-p-rs',
      etag: 'e-prs',
      recurring: true,
      recurrence_id: '2027-03-16T10:00:00Z',
    });
    const recSeriesSnap = makeSnapshot({
      id: 'evt-p-rs',
      etag: 'e-prs',
      recurring: true,
      recurrence: { frequency: 'weekly' },
      organizer: 'ext@example.org',
      participation: 'needs_action',
    });
    storeA.getState().dispatch({ type: 'openEvent', event: recSeriesEvt, snapshot: recSeriesSnap });
    storeA.getState().dispatch({ type: 'respondToInvitation', status: 'accepted' });
    expect(storeA.getState().session.active.kind).toBe('respondScope');
    storeA.getState().dispatch({ type: 'phoneBack' });
    expect(storeA.getState().session.active.kind).toBe('details');
    expect(storeA.getState().session.focusCue?.target).toBe('edit-rsvp-button');
    storeA.getState().dispatch({ type: 'dismiss' });

    // 4. Phone Back auto-save -> invite confirmation handoff on dirty Sent Invitation editor, and invite step-back restores editor!
    storeA.getState().dispatch({ type: 'openNew' });
    storeA.getState().dispatch({ type: 'expandToFullEditor' });
    storeA.getState().dispatch({
      type: 'updateEditorField',
      patch: { summary: 'Dinner with Alice', attendees: ['alice@example.org'] },
    });
    expect(storeA.getState().dispatch({ type: 'phoneBack' })).toEqual([]);
    const handoffInvite = storeA.getState().session.active;
    expect(handoffInvite.kind).toBe('invite');
    if (handoffInvite.kind === 'invite') {
      expect(handoffInvite.from).toBe('create');
      expect(handoffInvite.plan).toEqual({
        invite: ['alice@example.org'],
        update: [],
        cancel: [],
      });
    }

    // Pressing Phone Back from invite steps back to the editor (re-arming Back).
    storeA.getState().dispatch({ type: 'phoneBack' });
    expect(storeA.getState().session.active.kind).toBe('editor');
    expect(storeA.getState().session.focusCue?.target).toBe('title');

    // With no outbound SMTP Mail Account (`senders: []`), Phone Back auto-saves quietly without entering invite.
    storeA.getState().dispatch({ type: 'syncContext', context: { senders: [] } });
    const quietAutoSave = storeA.getState().dispatch({ type: 'phoneBack' });
    expect(quietAutoSave).toMatchObject([{ kind: 'createEvent' }]);
    const qaOp = quietAutoSave[0]?.kind === 'createEvent' ? quietAutoSave[0].opID : -1;
    storeA.getState().dispatch({ type: 'settleMutation', settlement: { opID: qaOp, ok: true } });

    // 5. Phone Back from non-recurring gridTimeChange invite closes cleanly to idle (no prior dialog page).
    storeA.getState().dispatch({ type: 'syncContext', context: { senders: [SENDER_PRIMARY] } });
    const sentEvt = makeEvent({ id: 'evt-p-drag', etag: 'e-pdr', has_guests: true });
    const sentSnap = makeSnapshot({
      id: 'evt-p-drag',
      etag: 'e-pdr',
      has_guests: true,
      organizer: 'me@example.test',
      attendees: ['alice@example.org'],
    });
    storeA.getState().dispatch({
      type: 'openGridTimeChange',
      event: sentEvt,
      snapshot: sentSnap,
      timeChange: { kind: 'move', start: '2027-03-16T12:00:00' },
    });
    expect(storeA.getState().session.active.kind).toBe('invite');
    storeA.getState().dispatch({ type: 'phoneBack' });
    expect(storeA.getState().session.active.kind).toBe('idle');
  });

  it('covers occurrence-specific organizer sender matching, counter_blocked_reason/reauth/empty-accounts decline guards, and 412 rebase on invite & gridTimeChangePending failure', () => {
    const { storeA } = makeHarness({
      context: {
        senders: [SENDER_PRIMARY, SENDER_WORK],
        ownEmails: ['me@example.test', 'work@example.test'],
        accounts: [ACCOUNT_SMTP],
        identities: [SENDER_PRIMARY, SENDER_WORK],
      },
    });

    // 1. Recurring drag with occurrence-specific organizer filters invite senders to that organizer.
    const occOrgEvt = makeEvent({
      id: 'evt-occ-org',
      etag: 'e-oo1',
      recurring: true,
      recurrence_id: '2027-03-16T10:00:00Z',
      occurrence_details: {
        wall_start: '2027-03-16T10:00:00',
        wall_end: '2027-03-16T11:00:00',
        timezone: 'UTC',
        end_timezone: 'UTC',
        availability: 'busy',
        organizer: 'work@example.test',
        attendees: ['guest@example.org'],
        alarm_offsets: [],
        other_alarms: 0,
      },
    });
    const occOrgSnap = makeSnapshot({
      id: 'evt-occ-org',
      etag: 'e-oo1',
      recurring: true,
      recurrence: { frequency: 'weekly' },
      organizer: 'me@example.test',
      has_guests: true,
      attendees: ['guest@example.org'],
    });
    storeA.getState().dispatch({
      type: 'openGridTimeChange',
      event: occOrgEvt,
      snapshot: occOrgSnap,
      timeChange: { kind: 'move', start: '2027-03-16T12:00:00' },
    });
    storeA.getState().dispatch({ type: 'submit' });
    const invInfo = selectInviteViewInfo(storeA.getState().session);
    expect(invInfo?.usableSenders?.map((s) => s.id)).toEqual(['id-work']);
    expect(invInfo?.chosenSender).toBe('id-work');
    // Dismissing invite (even via close-button) steps back to originating editScope first.
    storeA.getState().dispatch({ type: 'dismiss', reason: 'close-button' });
    expect(storeA.getState().session.active.kind).toBe('editScope');
    storeA.getState().dispatch({ type: 'dismiss', reason: 'close-button' });
    expect(storeA.getState().session.active.kind).toBe('idle');

    // 2. Local decline SMTP guards: counter_blocked_reason overrides second SMTP account; reauth & empty accounts produce exact reasons.
    const blockedEvt = makeEvent({ id: 'evt-blk', etag: 'e-b1' });
    const blockedSnap = makeSnapshot({
      id: 'evt-blk',
      etag: 'e-b1',
      organizer: 'ext@example.org',
      participation: 'accepted',
      counter_blocked_reason:
        'Set up sending for me@example.test in Mail settings to propose a new time.',
    });
    storeA.getState().dispatch({ type: 'openEvent', event: blockedEvt, snapshot: blockedSnap });
    storeA.getState().dispatch({ type: 'startDecline' });
    expect(selectDeclineCapabilities(storeA.getState().session)).toMatchObject({
      canNotify: false,
      disabledReason:
        'Set up sending for me@example.test in Mail settings to notify the organizer. You can still decline without notifying to move this event to Trash.',
    });
    storeA.getState().dispatch({ type: 'dismiss', reason: 'close-button' });

    // Reauth required on matched self account.
    storeA.getState().dispatch({
      type: 'syncContext',
      context: {
        accounts: [
          {
            id: 'acc-1',
            email: 'me@example.test',
            has_smtp: true,
            state: 'reauthorization_required',
          },
        ],
        identities: [SENDER_PRIMARY],
      },
    });
    const reauthSnap = makeSnapshot({
      id: 'evt-reauth',
      etag: 'e-ra',
      organizer: 'ext@example.org',
      participation: 'accepted',
      attendee_statuses: [{ email: 'me@example.test', is_self: true, status: 'accepted' }],
    });
    storeA.getState().dispatch({
      type: 'openEvent',
      event: makeEvent({ id: 'evt-reauth', etag: 'e-ra' }),
      snapshot: reauthSnap,
    });
    storeA.getState().dispatch({ type: 'startDecline' });
    expect(selectDeclineCapabilities(storeA.getState().session)?.disabledReason).toContain(
      'Reconnect me@example.test in Mail settings',
    );
    storeA.getState().dispatch({ type: 'dismiss', reason: 'close-button' });

    // Empty accounts list -> no outbound SMTP Mail Account configured.
    storeA.getState().dispatch({ type: 'syncContext', context: { accounts: [], identities: [] } });
    storeA.getState().dispatch({
      type: 'openEvent',
      event: makeEvent({ id: 'evt-noacc', etag: 'e-na' }),
      snapshot: makeSnapshot({
        id: 'evt-noacc',
        etag: 'e-na',
        organizer: 'ext@example.org',
        participation: 'accepted',
      }),
    });
    storeA.getState().dispatch({ type: 'startDecline' });
    expect(selectDeclineCapabilities(storeA.getState().session)?.disabledReason).toContain(
      'No outbound SMTP Mail Account is configured',
    );
    storeA.getState().dispatch({ type: 'dismiss', reason: 'close-button' });

    // 3. 412 conflict on invite (from: 'edit') rebases snapshot + returnState cleanly on refetch.
    storeA.getState().dispatch({
      type: 'syncContext',
      context: {
        senders: [SENDER_PRIMARY],
        accounts: [ACCOUNT_SMTP],
        identities: [SENDER_PRIMARY],
      },
    });
    const invEditEvt = makeEvent({ id: 'evt-inv-412', etag: 'etag-i1', has_guests: true });
    const invEditSnap1 = makeSnapshot({
      id: 'evt-inv-412',
      etag: 'etag-i1',
      summary: 'Old',
      has_guests: true,
      organizer: 'me@example.test',
      attendees: ['guest@example.org'],
    });
    const invEditSnap2 = makeSnapshot({ ...invEditSnap1, etag: 'etag-i2' });
    storeA.getState().dispatch({
      type: 'openEdit',
      event: invEditEvt,
      snapshot: invEditSnap1,
      preferQuickEdit: false,
    });
    storeA.getState().dispatch({ type: 'updateEditorField', patch: { summary: 'New' } });
    storeA.getState().dispatch({ type: 'submit' });
    expect(storeA.getState().session.active.kind).toBe('invite');
    const p1 = storeA.getState().dispatch({ type: 'confirmInvite', send: true });
    const p1Op = p1[0]?.kind === 'patchEvent' ? p1[0].opID : -1;
    const p1Fail = storeA.getState().dispatch({
      type: 'settleMutation',
      settlement: { opID: p1Op, ok: false, status: 412, message: 'Stale' },
    });
    expect(p1Fail).toContainEqual({ kind: 'refetchEvent', eventID: 'evt-inv-412' });
    expect(storeA.getState().session.active.kind).toBe('invite');
    storeA.getState().dispatch({ type: 'syncContext', context: { snapshot: invEditSnap2 } });
    const p2 = storeA.getState().dispatch({ type: 'confirmInvite', send: true });
    expect(p2[0]).toMatchObject({ kind: 'patchEvent', eventID: 'evt-inv-412', etag: 'etag-i2' });
    const p2Op = p2[0]?.kind === 'patchEvent' ? p2[0].opID : -1;
    storeA.getState().dispatch({ type: 'settleMutation', settlement: { opID: p2Op, ok: true } });

    // 4. 412 failure during background gridTimeChangePending commit returns to idle with error toast + refetchEvent.
    const soloDragEvt = makeEvent({ id: 'evt-bg-412', etag: 'e-bg1' });
    const soloDragSnap = makeSnapshot({ id: 'evt-bg-412', etag: 'e-bg1', has_guests: false });
    const bgIntents = storeA.getState().dispatch({
      type: 'openGridTimeChange',
      event: soloDragEvt,
      snapshot: soloDragSnap,
      timeChange: { kind: 'move', start: '2027-03-16T14:00:00' },
    });
    const bgOp = bgIntents[0]?.kind === 'commitGridTimeChange' ? bgIntents[0].opID : -1;
    const bgFail = storeA.getState().dispatch({
      type: 'settleMutation',
      settlement: { opID: bgOp, ok: false, status: 412, message: 'Event changed on server.' },
    });
    expect(storeA.getState().session.active.kind).toBe('idle');
    expect(bgFail).toContainEqual({
      kind: 'showToast',
      message: 'Event changed on server.',
      tone: 'error',
    });
    expect(bgFail).toContainEqual({ kind: 'refetchEvent', eventID: 'evt-bg-412' });
  });

  it('handles critic regressions: recurring RSVP/counter new-ETag sync, hidden decline note omission, 412 on drag invite, recurring editScope sender wait, 412 edit invite Back/unmount preservation, recovered empty-sender detail, and invite close-button step-back', () => {
    const { storeA } = makeHarness({
      context: {
        senders: [SENDER_PRIMARY],
        ownEmails: ['me@example.test'],
        accounts: [ACCOUNT_SMTP],
        identities: [SENDER_PRIMARY],
      },
    });

    // 1. Recurring occurrence Accept/Maybe & Propose new time settling with a NEW ETag syncs selection.etag so details stays responsive.
    const recOcc = makeEvent({
      id: 'evt-rec-etag',
      etag: 'etag-1',
      recurring: true,
      recurrence_id: '2027-03-16T10:00:00Z',
    });
    const recSnap1 = makeSnapshot({
      id: 'evt-rec-etag',
      etag: 'etag-1',
      recurring: true,
      recurrence: { frequency: 'weekly' },
      organizer: 'ext@example.org',
      participation: 'needs_action',
      can_counter: true,
    });
    storeA.getState().dispatch({ type: 'openEvent', event: recOcc, snapshot: recSnap1 });
    storeA.getState().dispatch({ type: 'respondToInvitation', status: 'tentative' });
    const respIntents = storeA
      .getState()
      .dispatch({ type: 'confirmRespondScope', scope: 'occurrence' });
    const respOp = respIntents[0]?.kind === 'respondToInvitation' ? respIntents[0].opID : -1;
    storeA.getState().dispatch({
      type: 'settleMutation',
      settlement: {
        opID: respOp,
        ok: true,
        event: { ...recSnap1, etag: 'etag-2', participation: 'tentative' },
      },
    });
    expect(selectDetailsRSVPInfo(storeA.getState().session)?.showInvitationResponse).toBe(true);
    // User can immediately propose a new time, settle with etag-3, and still Decline without stale-occurrence lockout!
    storeA.getState().dispatch({ type: 'setDetailsProposingCounter', open: true });
    const cnt = storeA.getState().dispatch({
      type: 'submitCounterProposal',
      payload: {
        start: '2027-03-16T14:00:00',
        end: '2027-03-16T15:00:00',
        all_day: false,
        timezone: 'UTC',
        status: 'tentative',
      },
    });
    expect(cnt[0]).toMatchObject({ kind: 'proposeNewTime', etag: 'etag-2' });
    const cntOp = cnt[0]?.kind === 'proposeNewTime' ? cnt[0].opID : -1;
    storeA.getState().dispatch({
      type: 'settleMutation',
      settlement: {
        opID: cntOp,
        ok: true,
        event: { ...recSnap1, etag: 'etag-3', participation: 'tentative' },
      },
    });
    expect(selectDetailsRSVPInfo(storeA.getState().session)?.showInvitationResponse).toBe(true);
    storeA.getState().dispatch({ type: 'startDecline' });
    expect(storeA.getState().session.active.kind).toBe('decline');

    // 2. Hidden decline note (`showNote: false`) is NOT emailed on confirmDecline({ notify: true }); submitting open note form DOES include it.
    storeA.getState().dispatch({ type: 'toggleDeclineNote', open: true });
    storeA.getState().dispatch({ type: 'setDeclineNote', note: 'private draft note' });
    storeA.getState().dispatch({ type: 'toggleDeclineNote', open: false });
    const noNoteDecline = storeA.getState().dispatch({ type: 'confirmDecline', notify: true });
    expect(noNoteDecline[0]).toMatchObject({
      kind: 'respondToInvitation',
      body: {
        status: 'declined',
        scope: 'occurrence',
        recurrence_id: '2027-03-16T10:00:00Z',
        notify: true,
      },
    });
    expect(
      noNoteDecline[0]?.kind === 'respondToInvitation' && noNoteDecline[0].body.comment,
    ).toBeUndefined();
    const nndOp = noNoteDecline[0]?.kind === 'respondToInvitation' ? noNoteDecline[0].opID : -1;
    storeA.getState().dispatch({ type: 'settleMutation', settlement: { opID: nndOp, ok: true } });

    // 3. 412 on gridTimeChange invite returns to idle with error toast + refetchEvent (never traps user with stale selection ETag).
    const dragEvt = makeEvent({ id: 'evt-drag-412', etag: 'etag-d1', has_guests: true });
    const dragSnap = makeSnapshot({
      id: 'evt-drag-412',
      etag: 'etag-d1',
      has_guests: true,
      organizer: 'me@example.test',
      attendees: ['guest@example.org'],
    });
    storeA.getState().dispatch({
      type: 'openGridTimeChange',
      event: dragEvt,
      snapshot: dragSnap,
      timeChange: { kind: 'move', start: '2027-03-16T13:00:00' },
    });
    expect(storeA.getState().session.active.kind).toBe('invite');
    const dragSend = storeA.getState().dispatch({ type: 'confirmInvite', send: true });
    const dragOp = dragSend[0]?.kind === 'commitGridTimeChange' ? dragSend[0].opID : -1;
    const drag412 = storeA.getState().dispatch({
      type: 'settleMutation',
      settlement: {
        opID: dragOp,
        ok: false,
        status: 412,
        message: 'This event changed. Try again with its latest time.',
      },
    });
    expect(storeA.getState().session.active.kind).toBe('idle');
    expect(drag412).toContainEqual({
      kind: 'showToast',
      message: 'This event changed. Try again with its latest time.',
      tone: 'error',
    });
    expect(drag412).toContainEqual({ kind: 'refetchEvent', eventID: 'evt-drag-412' });

    // 4. Recurring editScope submitted while senders are loading waits for senders; resolving to [] saves quietly with "Attendees weren't emailed.".
    storeA.getState().dispatch({
      type: 'syncContext',
      context: {
        senders: undefined,
        sendersFailed: false,
        accounts: undefined,
        identities: undefined,
      },
    });
    const recSent = makeEvent({
      id: 'evt-rec-wait',
      etag: 'etag-rw1',
      recurring: true,
      recurrence_id: '2027-03-16T10:00:00Z',
    });
    const recSentSnap = makeSnapshot({
      id: 'evt-rec-wait',
      etag: 'etag-rw1',
      recurring: true,
      recurrence: { frequency: 'weekly' },
      has_guests: true,
      organizer: 'me@example.test',
      attendees: ['guest@example.org'],
    });
    storeA.getState().dispatch({
      type: 'openGridTimeChange',
      event: recSent,
      snapshot: recSentSnap,
      timeChange: { kind: 'move', start: '2027-03-16T12:00:00' },
    });
    expect(storeA.getState().dispatch({ type: 'submit' })).toEqual([]);
    const waitingScope = storeA.getState().session.active;
    expect(waitingScope.kind).toBe('editScope');
    if (waitingScope.kind === 'editScope') {
      expect(waitingScope.waitingForSenders).toBe(true);
    }
    // Senders load as empty -> commits quietly without ever opening invite!
    const settledSenders = storeA.getState().dispatch({
      type: 'syncContext',
      context: { senders: [], sendersFailed: false },
    });
    expect(storeA.getState().session.active.kind).toBe('editScope');
    expect(settledSenders).toMatchObject([{ kind: 'commitGridTimeChange', scope: 'occurrence' }]);
    const rwOp = settledSenders[0]?.kind === 'commitGridTimeChange' ? settledSenders[0].opID : -1;
    const rwDone = storeA.getState().dispatch({
      type: 'settleMutation',
      settlement: { opID: rwOp, ok: true },
    });
    expect(rwDone).toContainEqual({
      kind: 'showToast',
      message: 'Event moved',
      detail: "Attendees weren't emailed.",
    });

    // 5. Going Back (or unmounting) after a 412 on an edit's invite step preserves error + conflictStale so refetch rebases ETag!
    storeA.getState().dispatch({
      type: 'syncContext',
      context: { senders: [SENDER_PRIMARY], sendersFailed: false },
    });
    const editInvEvt = makeEvent({ id: 'evt-edit-412', etag: 'etag-e1', has_guests: true });
    const editInvSnap1 = makeSnapshot({
      id: 'evt-edit-412',
      etag: 'etag-e1',
      summary: 'Before',
      has_guests: true,
      organizer: 'me@example.test',
      attendees: ['guest@example.org'],
    });
    const editInvSnap2 = makeSnapshot({ ...editInvSnap1, etag: 'etag-e2' });
    storeA.getState().dispatch({
      type: 'openEdit',
      event: editInvEvt,
      snapshot: editInvSnap1,
      preferQuickEdit: false,
    });
    storeA.getState().dispatch({ type: 'updateEditorField', patch: { summary: 'After' } });
    storeA.getState().dispatch({ type: 'submit' });
    expect(storeA.getState().session.active.kind).toBe('invite');
    const eSend = storeA.getState().dispatch({ type: 'confirmInvite', send: true });
    const eOp = eSend[0]?.kind === 'patchEvent' ? eSend[0].opID : -1;
    storeA.getState().dispatch({
      type: 'settleMutation',
      settlement: { opID: eOp, ok: false, status: 412, message: 'Stale edit' },
    });
    // Press Back (or close-button) BEFORE refetch arrives -> returns to editor with conflictStale + error intact!
    storeA.getState().dispatch({ type: 'dismiss', reason: 'close-button' });
    const backEd = storeA.getState().session.active;
    expect(backEd.kind).toBe('editor');
    if (backEd.kind === 'editor') {
      expect(backEd.conflictStale).toBe(true);
      expect(backEd.error).toBe('Stale edit');
      expect(backEd.fields.summary).toBe('After');
    }
    // Refetch arrives -> editor rebases to etag-e2 while preserving user edits.
    storeA.getState().dispatch({ type: 'syncContext', context: { snapshot: editInvSnap2 } });
    storeA.getState().dispatch({ type: 'submit' });
    const eRetry = storeA.getState().dispatch({ type: 'confirmInvite', send: true });
    expect(eRetry[0]).toMatchObject({
      kind: 'patchEvent',
      eventID: 'evt-edit-412',
      etag: 'etag-e2',
    });
    const eOp2 = eRetry[0]?.kind === 'patchEvent' ? eRetry[0].opID : -1;
    storeA.getState().dispatch({ type: 'settleMutation', settlement: { opID: eOp2, ok: true } });

    // Also verify unmountView after 412 on invite preserves conflictStale on preservedDraft.
    storeA.getState().dispatch({
      type: 'openEdit',
      event: editInvEvt,
      snapshot: editInvSnap1,
      preferQuickEdit: false,
    });
    storeA.getState().dispatch({ type: 'updateEditorField', patch: { summary: 'After unmount' } });
    storeA.getState().dispatch({ type: 'submit' });
    const euSend = storeA.getState().dispatch({ type: 'confirmInvite', send: true });
    const euOp = euSend[0]?.kind === 'patchEvent' ? euSend[0].opID : -1;
    storeA.getState().dispatch({
      type: 'settleMutation',
      settlement: { opID: euOp, ok: false, status: 412, message: 'Stale unmount' },
    });
    storeA.getState().dispatch({ type: 'unmountView' });
    expect(storeA.getState().session.preservedDraft?.conflictStale).toBe(true);
    expect(storeA.getState().session.preservedDraft?.error).toBe('Stale unmount');
    storeA.getState().dispatch({ type: 'clearForUser' });

    // 6. Failed sender load that recovers to empty sender list while drag invite is open still emits "Attendees weren't emailed." on Don't send.
    storeA.getState().dispatch({
      type: 'syncContext',
      context: { senders: undefined, sendersFailed: true },
    });
    storeA.getState().dispatch({
      type: 'openGridTimeChange',
      event: dragEvt,
      snapshot: dragSnap,
      timeChange: { kind: 'move', start: '2027-03-16T14:00:00' },
    });
    expect(storeA.getState().session.active.kind).toBe('invite');
    storeA.getState().dispatch({
      type: 'syncContext',
      context: { senders: [], sendersFailed: false },
    });
    const recDontSend = storeA.getState().dispatch({ type: 'confirmInvite', send: false });
    const recOp = recDontSend[0]?.kind === 'commitGridTimeChange' ? recDontSend[0].opID : -1;
    const recToastIntents = storeA.getState().dispatch({
      type: 'settleMutation',
      settlement: { opID: recOp, ok: true, event: { ...dragSnap, etag: 'etag-d2' } },
    });
    expect(recToastIntents).toContainEqual({
      kind: 'showToast',
      message: 'Event moved',
      detail: "Attendees weren't emailed.",
      undo: {
        kind: 'revertGridTimeChange',
        action: 'move',
        eventID: 'evt-drag-412',
        etag: 'etag-d2',
        body: { start: '2027-03-16T10:00:00', end: '2027-03-16T11:00:00' },
      },
    });
  });

  it('increments activeInstanceID when opening or replacing drafts so stateful form controls remount cleanly', () => {
    const { storeA } = makeHarness();

    storeA.getState().dispatch({ type: 'openNew' });
    const firstID = storeA.getState().session.activeInstanceID;
    expect(firstID).toBeGreaterThan(0);

    // Expanding quick -> create and typing keep the same instance ID.
    storeA.getState().dispatch({ type: 'expandToFullEditor' });
    storeA.getState().dispatch({ type: 'updateEditorField', patch: { summary: 'Weekly draft A' } });
    storeA.getState().dispatch({
      type: 'setEditorRecurrence',
      recurrence: { frequency: 'weekly' },
    });
    expect(storeA.getState().session.activeInstanceID).toBe(firstID);

    // Preserving across unmount/remount keeps the same instance ID.
    storeA.getState().dispatch({ type: 'unmountView' });
    storeA.getState().dispatch({ type: 'mountView' });
    expect(storeA.getState().session.activeInstanceID).toBe(firstID);

    // Replacing draft A with seeded draft B increments activeInstanceID and clears recurrence.
    storeA.getState().dispatch({
      type: 'openNew',
      seed: { title: 'Seeded draft B' },
    });
    expect(storeA.getState().session.replacePrompt?.kind).toBe('new');
    expect(storeA.getState().session.activeInstanceID).toBe(firstID);

    storeA.getState().dispatch({ type: 'confirmReplaceDraft' });
    const secondID = storeA.getState().session.activeInstanceID;
    expect(secondID).toBeGreaterThan(firstID);
    const active = storeA.getState().session.active;
    expect(active.kind).toBe('editor');
    if (active.kind === 'editor') {
      expect(active.fields.summary).toBe('Seeded draft B');
      expect(active.fields.recurrence).toBeUndefined();
    }
  });

  it('seeds conference_url, url, linkedEmail, and cleanest alarm units, treats whitespace attendeeText as clean, and preserves original self ATTENDEE order and guest-list fallbacks', () => {
    const { storeA } = makeHarness({
      context: {
        senders: [],
        ownEmails: ['alice.sync@gmail.com'],
      },
    });

    // 1. Loading solo event (has_guests: false, attendee_statuses absent) never flashes fallback attendees.
    const loadingSolo = makeEvent({
      id: 'evt-loading-solo',
      etag: 'e1',
      has_guests: false,
    });
    const loadingSoloSnap = makeSnapshot({
      id: 'evt-loading-solo',
      etag: 'e1',
      has_guests: false,
      attendees: ['Alice.Sync@Gmail.COM'],
      attendee_statuses: undefined,
    });
    storeA.getState().dispatch({ type: 'openEvent', event: loadingSolo });
    expect(selectDetailsGuestList(storeA.getState().session)).toEqual({ kind: 'none' });
    storeA
      .getState()
      .dispatch({ type: 'openEvent', event: loadingSolo, snapshot: loadingSoloSnap });
    expect(selectDetailsGuestList(storeA.getState().session)).toEqual({ kind: 'none' });

    // 2. 1-on-1 Received Invitation (has_guests: false, external organizer) keeps self in guest list.
    const oneOnOne = makeEvent({
      id: 'evt-one-on-one',
      etag: 'e2',
      has_guests: false,
      participation: 'declined',
    });
    const oneOnOneSnap = makeSnapshot({
      id: 'evt-one-on-one',
      etag: 'e2',
      has_guests: false,
      participation: 'declined',
      organizer: 'ada@example.org',
      attendee_statuses: [{ email: 'alice.sync@gmail.com', is_self: true, status: 'declined' }],
    });
    storeA.getState().dispatch({ type: 'openEvent', event: oneOnOne, snapshot: oneOnOneSnap });
    expect(selectDetailsGuestList(storeA.getState().session)).toEqual({
      kind: 'statuses',
      items: [
        {
          email: 'alice.sync@gmail.com',
          is_self: true,
          status: 'declined',
          statusLabel: 'Declined',
        },
      ],
    });

    // 3. Older server payload without has_guests or attendee_statuses falls back to raw addresses.
    const legacyEvent = makeEvent({
      id: 'evt-legacy-guests',
      etag: 'e3',
    });
    const legacySnap = makeSnapshot({
      id: 'evt-legacy-guests',
      etag: 'e3',
      attendees: ['bob@example.org'],
    });
    storeA.getState().dispatch({ type: 'openEvent', event: legacyEvent, snapshot: legacySnap });
    expect(selectDetailsGuestList(storeA.getState().session)).toEqual({
      kind: 'addresses',
      items: ['bob@example.org'],
    });

    // 4. Editor seeding of conference_url, url, linkedEmail, cleanest alarm units, whitespace attendeeText,
    //    and original ATTENDEE order + case-insensitive self dedup on PATCH.
    const richEvent = makeEvent({
      id: 'evt-rich',
      etag: 'e4',
      has_guests: true,
    });
    const richSnap = makeSnapshot({
      id: 'evt-rich',
      etag: 'e4',
      has_guests: true,
      conference_url: 'https://video.example.test/design',
      url: 'https://docs.example.test/design',
      linked_email: {
        message_id: 'msg-rich',
        subject: 'Kickoff',
        sender: 'Ada',
        status: 'live',
      },
      attendees: ['bob@example.org', 'Alice.Sync@Gmail.COM'],
      attendee_statuses: [
        { email: 'bob@example.org', is_self: false, status: 'needs_action' },
        { email: 'Alice.Sync@Gmail.COM', is_self: true, status: 'accepted' },
      ],
      alarm_offsets: [
        { position: 1, minutes_before: 43200 },
        { position: 2, minutes_before: 10080 },
        { position: 3, minutes_before: 1440 },
        { position: 4, minutes_before: 60 },
      ],
    });
    storeA.getState().dispatch({ type: 'openEdit', event: richEvent, snapshot: richSnap });
    storeA.getState().dispatch({ type: 'expandToFullEditor' });

    const editActive = storeA.getState().session.active;
    expect(editActive.kind).toBe('editor');
    if (editActive.kind === 'editor') {
      expect(editActive.fields.conference_url).toBe('https://video.example.test/design');
      expect(editActive.fields.url).toBe('https://docs.example.test/design');
      expect(editActive.fields.linkedEmail).toEqual({
        message_id: 'msg-rich',
        subject: 'Kickoff',
        sender: 'Ada',
        status: 'live',
      });
      expect(editActive.fields.alarms).toEqual([
        { key: 1, position: 1, value: '30', unit: 'days' },
        { key: 2, position: 2, value: '1', unit: 'weeks' },
        { key: 3, position: 3, value: '1', unit: 'days' },
        { key: 4, position: 4, value: '1', unit: 'hours' },
      ]);
      expect(isEditorDirtyForShell(editActive)).toBe(false);
    }

    // Whitespace-only attendeeText does not mark the editor dirty.
    storeA.getState().dispatch({ type: 'updateEditorField', patch: { attendeeText: '   ' } });
    expect(hasDirtyDraft(storeA.getState().session)).toBe(false);

    // Clearing conference_url or removing linkedEmail marks dirty independently.
    storeA.getState().dispatch({ type: 'updateEditorField', patch: { conference_url: '' } });
    expect(hasDirtyDraft(storeA.getState().session)).toBe(true);
    storeA.getState().dispatch({
      type: 'updateEditorField',
      patch: { conference_url: 'https://video.example.test/design', linkedEmail: undefined },
    });
    expect(hasDirtyDraft(storeA.getState().session)).toBe(true);

    // Typing a case-variant copy of hidden self alongside a new guest preserves original order without duplicates.
    storeA.getState().dispatch({
      type: 'updateEditorField',
      patch: {
        linkedEmail: { message_id: 'msg-rich', subject: 'Kickoff', sender: 'Ada' },
        attendees: ['bob@example.org', 'cy@example.org'],
        attendeeText: 'alice.sync@gmail.com',
      },
    });
    const intents = storeA.getState().dispatch({ type: 'submit' });
    expect(intents).toEqual([
      {
        kind: 'patchEvent',
        opID: 1,
        eventID: 'evt-rich',
        etag: 'e4',
        body: { attendees: ['bob@example.org', 'Alice.Sync@Gmail.COM', 'cy@example.org'] },
      },
    ]);
  });

  it('performs a 3-way field merge on 412 rebase so retrying sends only the user title edit across editor, quickEdit, preservedDraft, and invite', () => {
    const sender: CalendarSenderIdentity = {
      id: 'sender-primary',
      account_id: 'acc-1',
      email: 'me@example.test',
      is_primary: true,
    };

    const baseEvent = makeEvent({
      id: 'evt-3way',
      etag: 'etag-v1',
      summary: 'Original title',
      start: '2027-03-16T10:00:00Z',
      end: '2027-03-16T11:00:00Z',
      has_guests: false,
    });
    const baseSnap = makeSnapshot({
      id: 'evt-3way',
      etag: 'etag-v1',
      summary: 'Original title',
      start: '2027-03-16T10:00:00Z',
      end: '2027-03-16T11:00:00Z',
      wall_start: '2027-03-16T10:00:00',
      wall_end: '2027-03-16T11:00:00',
      timezone: 'UTC',
      location: 'Room A',
      description: 'Original notes',
      conference_url: '',
      url: '',
      has_guests: false,
      attendees: [],
      attendee_statuses: [],
    });
    const remoteSnap = makeSnapshot({
      ...baseSnap,
      etag: 'etag-v2',
      start: '2027-03-16T14:00:00Z',
      end: '2027-03-16T15:30:00Z',
      wall_start: '2027-03-16T14:00:00',
      wall_end: '2027-03-16T15:30:00',
      location: 'Room B',
      description: 'Remote notes',
      conference_url: 'https://video.example.test/remote',
      url: 'https://docs.example.test/remote',
      has_guests: true,
      organizer: 'me@example.test',
      attendees: ['me@example.test', 'bob@example.test'],
      attendee_statuses: [
        { email: 'me@example.test', is_self: true, status: 'accepted' },
        { email: 'bob@example.test', is_self: false, status: 'needs_action' },
      ],
    });

    // 1. Active editor 412 rebase: user edits ONLY title while remote edits time, location, description, URLs, and adds bob@example.test.
    {
      const { storeA } = makeHarness({
        context: { senders: [sender], ownEmails: ['me@example.test'] },
      });
      storeA.getState().dispatch({
        type: 'openEdit',
        event: baseEvent,
        snapshot: baseSnap,
        preferQuickEdit: false,
      });
      storeA.getState().dispatch({
        type: 'updateEditorField',
        patch: { summary: 'User edited title' },
      });
      const firstIntents = storeA.getState().dispatch({ type: 'submit' });
      const op1 = firstIntents[0]?.kind === 'patchEvent' ? firstIntents[0].opID : -1;
      storeA.getState().dispatch({
        type: 'settleMutation',
        settlement: { opID: op1, ok: false, status: 412, message: 'Changed remotely' },
      });
      storeA.getState().dispatch({ type: 'syncContext', context: { snapshot: remoteSnap } });

      const active = storeA.getState().session.active;
      expect(active.kind).toBe('editor');
      if (active.kind === 'editor') {
        expect(active.conflictStale).toBe(false);
        expect(active.fields.summary).toBe('User edited title');
        expect(active.fields.start).toBe('2027-03-16T14:00:00');
        expect(active.fields.end).toBe('2027-03-16T15:30:00');
        expect(active.fields.location).toBe('Room B');
        expect(active.fields.description).toBe('Remote notes');
        expect(active.fields.conference_url).toBe('https://video.example.test/remote');
        expect(active.fields.url).toBe('https://docs.example.test/remote');
        expect(active.fields.attendees).toEqual(['bob@example.test']);
        expect(active.fields.hiddenSelfAttendees).toEqual(['me@example.test']);
      }

      // Retrying now enters invite for newly added remote guest bob@example.test, and sends ONLY { summary }.
      expect(storeA.getState().dispatch({ type: 'submit' })).toEqual([]);
      const invite = storeA.getState().session.active;
      expect(invite.kind).toBe('invite');
      if (invite.kind === 'invite') {
        expect(invite.plan).toEqual({ invite: [], update: ['bob@example.test'], cancel: [] });
      }
      const retryIntents = storeA.getState().dispatch({ type: 'confirmInvite', send: true });
      expect(retryIntents).toEqual([
        {
          kind: 'patchEvent',
          opID: op1 + 1,
          eventID: 'evt-3way',
          etag: 'etag-v2',
          body: { summary: 'User edited title' },
          invitations: { from: 'sender-primary', to: ['bob@example.test'] },
        },
      ]);
    }

    // 2. Active quickEdit 412 rebase: user edits ONLY title while remote edits time, location, description, and adds bob@example.test.
    {
      const { storeA } = makeHarness({
        context: { senders: [sender], ownEmails: ['me@example.test'] },
      });
      storeA.getState().dispatch({
        type: 'openEdit',
        event: baseEvent,
        snapshot: baseSnap,
        preferQuickEdit: true,
      });
      expect(storeA.getState().session.active.kind).toBe('quickForm');
      storeA.getState().dispatch({
        type: 'updateQuickField',
        patch: { summary: 'Quick title edit' },
      });
      const firstIntents = storeA.getState().dispatch({ type: 'submit' });
      const op1 = firstIntents[0]?.kind === 'patchEvent' ? firstIntents[0].opID : -1;
      storeA.getState().dispatch({
        type: 'settleMutation',
        settlement: { opID: op1, ok: false, status: 412, message: 'Changed remotely' },
      });
      storeA.getState().dispatch({ type: 'syncContext', context: { snapshot: remoteSnap } });

      const active = storeA.getState().session.active;
      expect(active.kind).toBe('quickForm');
      if (active.kind === 'quickForm') {
        expect(active.conflictStale).toBe(false);
        expect(active.draft.summary).toBe('Quick title edit');
        expect(active.draft.location).toBe('Room B');
        expect(active.draft.start).toBe(14 * 60);
        expect(active.draft.end).toBe(15 * 60 + 30);
        expect(active.before.location).toBe('Room B');
        expect(active.before.start).toBe(14 * 60);
        expect(active.before.end).toBe(15 * 60 + 30);
      }

      // Retrying opens invite for remote guest bob and sends ONLY { summary }.
      expect(storeA.getState().dispatch({ type: 'submit' })).toEqual([]);
      const retryIntents = storeA.getState().dispatch({ type: 'confirmInvite', send: false });
      expect(retryIntents).toEqual([
        {
          kind: 'patchEvent',
          opID: op1 + 1,
          eventID: 'evt-3way',
          etag: 'etag-v2',
          body: { summary: 'Quick title edit' },
        },
      ]);
    }

    // 3. preservedDraft 412 rebase (both editor and quickEdit variants while stashed behind an overlay).
    for (const preferQuickEdit of [false, true]) {
      const { storeA } = makeHarness({
        context: { senders: [], ownEmails: ['me@example.test'] },
      });
      storeA.getState().dispatch({
        type: 'openEdit',
        event: baseEvent,
        snapshot: baseSnap,
        preferQuickEdit,
      });
      if (preferQuickEdit) {
        storeA
          .getState()
          .dispatch({ type: 'updateQuickField', patch: { summary: 'Preserved title edit' } });
      } else {
        storeA
          .getState()
          .dispatch({ type: 'updateEditorField', patch: { summary: 'Preserved title edit' } });
      }
      const firstIntents = storeA.getState().dispatch({ type: 'submit' });
      const op1 = firstIntents[0]?.kind === 'patchEvent' ? firstIntents[0].opID : -1;

      // External overlay opens mid-flight, stashing the active draft into preservedDraft.
      storeA.getState().dispatch({ type: 'syncContext', context: { externalOverlayOpen: true } });
      expect(storeA.getState().session.active.kind).toBe('idle');
      expect(storeA.getState().session.preservedDraft).not.toBeNull();

      // 412 settles while overlay is open, then fresh remoteSnap rebases preservedDraft in place.
      storeA.getState().dispatch({
        type: 'settleMutation',
        settlement: { opID: op1, ok: false, status: 412, message: 'Changed remotely' },
      });
      storeA.getState().dispatch({ type: 'syncContext', context: { snapshot: remoteSnap } });
      expect(storeA.getState().session.preservedDraft?.conflictStale).toBe(false);

      // Closing overlay auto-resumes the rebased draft; retry sends ONLY { summary }.
      storeA.getState().dispatch({ type: 'syncContext', context: { externalOverlayOpen: false } });
      const retryIntents = storeA.getState().dispatch({ type: 'submit' });
      expect(retryIntents).toEqual([
        {
          kind: 'patchEvent',
          opID: op1 + 1,
          eventID: 'evt-3way',
          etag: 'etag-v2',
          body: { summary: 'Preserved title edit' },
        },
      ]);
    }

    // 4. Invite-step 412 rebase: starts with alice, remote edits time/location/description AND adds bob ->
    //    recomputes InvitationPlan to include both alice & bob and sends ONLY { summary }.
    {
      const inviteEvent = makeEvent({ ...baseEvent, has_guests: true });
      const inviteSnapV1 = makeSnapshot({
        ...baseSnap,
        has_guests: true,
        organizer: 'me@example.test',
        attendees: ['me@example.test', 'alice@example.test'],
        attendee_statuses: [
          { email: 'me@example.test', is_self: true, status: 'accepted' },
          { email: 'alice@example.test', is_self: false, status: 'accepted' },
        ],
      });
      const inviteSnapV2 = makeSnapshot({
        ...remoteSnap,
        attendees: ['me@example.test', 'alice@example.test', 'bob@example.test'],
        attendee_statuses: [
          { email: 'me@example.test', is_self: true, status: 'accepted' },
          { email: 'alice@example.test', is_self: false, status: 'accepted' },
          { email: 'bob@example.test', is_self: false, status: 'needs_action' },
        ],
      });

      const { storeA } = makeHarness({
        context: { senders: [sender], ownEmails: ['me@example.test'] },
      });
      storeA.getState().dispatch({
        type: 'openEdit',
        event: inviteEvent,
        snapshot: inviteSnapV1,
        preferQuickEdit: false,
      });
      storeA.getState().dispatch({
        type: 'updateEditorField',
        patch: { summary: 'Invite rebase title' },
      });
      expect(storeA.getState().dispatch({ type: 'submit' })).toEqual([]);
      const inviteBefore = storeA.getState().session.active;
      expect(inviteBefore.kind).toBe('invite');
      if (inviteBefore.kind === 'invite') {
        expect(inviteBefore.plan).toEqual({
          invite: [],
          update: ['alice@example.test'],
          cancel: [],
        });
      }

      const send1 = storeA.getState().dispatch({ type: 'confirmInvite', send: true });
      const op1 = send1[0]?.kind === 'patchEvent' ? send1[0].opID : -1;
      storeA.getState().dispatch({
        type: 'settleMutation',
        settlement: { opID: op1, ok: false, status: 412, message: 'Changed remotely' },
      });
      storeA.getState().dispatch({ type: 'syncContext', context: { snapshot: inviteSnapV2 } });

      const inviteAfter = storeA.getState().session.active;
      expect(inviteAfter.kind).toBe('invite');
      if (inviteAfter.kind === 'invite') {
        expect(inviteAfter.conflictStale).toBe(false);
        expect(inviteAfter.snapshot?.etag).toBe('etag-v2');
        expect(inviteAfter.plan).toEqual({
          invite: [],
          update: ['alice@example.test', 'bob@example.test'],
          cancel: [],
        });
      }

      const send2 = storeA.getState().dispatch({ type: 'confirmInvite', send: true });
      expect(send2).toEqual([
        {
          kind: 'patchEvent',
          opID: op1 + 1,
          eventID: 'evt-3way',
          etag: 'etag-v2',
          body: { summary: 'Invite rebase title' },
          invitations: {
            from: 'sender-primary',
            to: ['alice@example.test', 'bob@example.test'],
          },
        },
      ]);

      // If remote removed all guests before a 412 at invite, rebasing returns to editor (no empty invite screen).
      const noGuestsV3 = makeSnapshot({
        ...remoteSnap,
        etag: 'etag-v3',
        has_guests: false,
        attendees: [],
        attendee_statuses: [],
      });
      storeA.getState().dispatch({
        type: 'settleMutation',
        settlement: { opID: op1 + 1, ok: false, status: 412, message: 'Guests removed remotely' },
      });
      storeA.getState().dispatch({ type: 'syncContext', context: { snapshot: noGuestsV3 } });
      const returnedEditor = storeA.getState().session.active;
      expect(returnedEditor.kind).toBe('editor');
      if (returnedEditor.kind === 'editor') {
        expect(returnedEditor.error).toBe('Guests removed remotely');
        expect(returnedEditor.fields.attendees).toEqual([]);
      }
      const send3 = storeA.getState().dispatch({ type: 'submit' });
      expect(send3).toEqual([
        {
          kind: 'patchEvent',
          opID: op1 + 2,
          eventID: 'evt-3way',
          etag: 'etag-v3',
          body: { summary: 'Invite rebase title' },
        },
      ]);
    }
  });

  it('auto-resumes a failed draft save when idle/mounted, and emits an error toast while preserving the error when hidden', () => {
    // 1. Overlay opened and closed mid-save -> 500 auto-resumes draft with inline error and no redundant toast.
    {
      const { storeA } = makeHarness();
      storeA.getState().dispatch({ type: 'openNew' });
      storeA
        .getState()
        .dispatch({ type: 'updateEditorField', patch: { summary: 'Flight check-in' } });
      const submitIntents = storeA.getState().dispatch({ type: 'submit' });
      const opID = submitIntents[0]?.kind === 'createEvent' ? submitIntents[0].opID : -1;

      storeA.getState().dispatch({ type: 'syncContext', context: { externalOverlayOpen: true } });
      expect(storeA.getState().session.active.kind).toBe('idle');
      expect(storeA.getState().session.preservedDraft?.kind).toBe('editor');

      // Overlay closes while createEvent is still in flight -> stays idle because pendingOp !== null.
      storeA.getState().dispatch({ type: 'syncContext', context: { externalOverlayOpen: false } });
      expect(storeA.getState().session.active.kind).toBe('idle');

      // 500 failure settles -> auto-resumes draft immediately with error + focusCue('error') and no toast.
      const failIntents = storeA.getState().dispatch({
        type: 'settleMutation',
        settlement: { opID, ok: false, status: 500, message: 'Server unavailable' },
      });
      expect(failIntents).toEqual([]);
      expect(storeA.getState().session.preservedDraft).toBeNull();
      const resumed = storeA.getState().session.active;
      expect(resumed.kind).toBe('editor');
      if (resumed.kind === 'editor') {
        expect(resumed.fields.summary).toBe('Flight check-in');
        expect(resumed.error).toBe('Server unavailable');
      }
      expect(storeA.getState().session.focusCue?.target).toBe('error');
    }

    // 2. View still unmounted mid-save -> 500 emits error toast and preserves error until mountView.
    {
      const { storeA } = makeHarness();
      storeA.getState().dispatch({ type: 'openNew' });
      storeA.getState().dispatch({ type: 'updateEditorField', patch: { summary: 'Away save' } });
      const submitIntents = storeA.getState().dispatch({ type: 'submit' });
      const opID = submitIntents[0]?.kind === 'createEvent' ? submitIntents[0].opID : -1;

      storeA.getState().dispatch({ type: 'unmountView' });
      const failIntents = storeA.getState().dispatch({
        type: 'settleMutation',
        settlement: { opID, ok: false, status: 500, message: 'Save failed while away' },
      });
      expect(failIntents).toEqual([
        { kind: 'showToast', message: 'Save failed while away', tone: 'error' },
      ]);
      expect(storeA.getState().session.active.kind).toBe('idle');
      expect(storeA.getState().session.preservedDraft?.error).toBe('Save failed while away');

      // Returning to Calendar resumes the draft with its error intact.
      storeA.getState().dispatch({ type: 'mountView' });
      const returned = storeA.getState().session.active;
      expect(returned.kind).toBe('editor');
      if (returned.kind === 'editor') {
        expect(returned.error).toBe('Save failed while away');
      }
    }

    // 3. External overlay still open mid-save -> 500 emits error toast and preserves error until overlay closes.
    {
      const { storeA } = makeHarness();
      storeA.getState().dispatch({ type: 'openNew' });
      storeA.getState().dispatch({ type: 'updateEditorField', patch: { summary: 'Overlay save' } });
      const submitIntents = storeA.getState().dispatch({ type: 'submit' });
      const opID = submitIntents[0]?.kind === 'createEvent' ? submitIntents[0].opID : -1;

      storeA.getState().dispatch({ type: 'syncContext', context: { externalOverlayOpen: true } });
      const failIntents = storeA.getState().dispatch({
        type: 'settleMutation',
        settlement: { opID, ok: false, status: 500, message: 'Save failed behind overlay' },
      });
      expect(failIntents).toEqual([
        { kind: 'showToast', message: 'Save failed behind overlay', tone: 'error' },
      ]);
      expect(storeA.getState().session.active.kind).toBe('idle');
      expect(storeA.getState().session.preservedDraft?.error).toBe('Save failed behind overlay');

      storeA.getState().dispatch({ type: 'syncContext', context: { externalOverlayOpen: false } });
      const returned = storeA.getState().session.active;
      expect(returned.kind).toBe('editor');
      if (returned.kind === 'editor') {
        expect(returned.error).toBe('Save failed behind overlay');
      }
    }
  });

  it('attaches clearedDraft to scheduleDelete and restores it symmetrically via rollbackImmediateDelete unless replaced', () => {
    const { slot, storeA } = makeHarness();
    const soloEvent = makeEvent({
      id: 'evt-imm-del',
      etag: 'e1',
      summary: 'Dentist',
      has_guests: false,
    });
    const soloSnap = makeSnapshot({
      id: 'evt-imm-del',
      etag: 'e1',
      summary: 'Dentist',
      has_guests: false,
      attendees: [],
      attendee_statuses: [],
    });

    // Hold a dirty preservedDraft on evt-imm-del, then open details and delete immediately.
    storeA.getState().dispatch({
      type: 'openEdit',
      event: soloEvent,
      snapshot: soloSnap,
      preferQuickEdit: false,
    });
    storeA.getState().dispatch({
      type: 'updateEditorField',
      patch: { summary: 'Dentist (with notes)', description: 'Bring insurance card' },
    });
    storeA.getState().dispatch({
      type: 'openEvent',
      event: soloEvent,
      snapshot: soloSnap,
      detailsStatus: 'ready',
    });
    expect(storeA.getState().session.preservedDraft?.kind).toBe('editor');
    expect(hasCalendarDraftInSlot(slot.getState(), 'user-a')).toBe(true);

    const deleteIntents = storeA
      .getState()
      .dispatch({ type: 'startDetailsAction', action: 'delete' });
    const schedule = deleteIntents.find((i) => i.kind === 'scheduleDelete');
    expect(schedule?.kind).toBe('scheduleDelete');
    const clearedDraft = schedule?.kind === 'scheduleDelete' ? schedule.clearedDraft : undefined;
    expect(clearedDraft?.kind).toBe('editor');
    expect(storeA.getState().session.preservedDraft).toBeNull();
    expect(hasCalendarDraftInSlot(slot.getState(), 'user-a')).toBe(false);

    // Rolling back restores preservedDraft and re-dirties the Shell slot.
    storeA.getState().dispatch({ type: 'rollbackImmediateDelete', draft: clearedDraft! });
    expect(storeA.getState().session.preservedDraft).toEqual(clearedDraft);
    expect(hasCalendarDraftInSlot(slot.getState(), 'user-a')).toBe(true);

    // If a newer draft is already dirty, rollback does not clobber it.
    storeA.getState().dispatch({ type: 'openNew' });
    storeA.getState().dispatch({ type: 'confirmReplaceDraft' });
    storeA.getState().dispatch({ type: 'updateEditorField', patch: { summary: 'Newer draft' } });
    storeA.getState().dispatch({ type: 'rollbackImmediateDelete', draft: clearedDraft! });
    expect(storeA.getState().session.preservedDraft).toBeNull();
    const newerActive = storeA.getState().session.active;
    expect(newerActive.kind).toBe('editor');
    if (newerActive.kind === 'editor') {
      expect(newerActive.fields.summary).toBe('Newer draft');
    }
  });
});
