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
  toggleEventAllDay,
  validateEventDraftTiming,
  validateQuickTiming,
  wallTime,
  type CalendarEvent,
  type CalendarEventDocument,
  type CalendarResource,
  type CalendarSessionReadContext,
  type CreateDraft,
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

    // Server settles with 412 while unmounted -> emits refetchEvent and attaches error + conflictStale to preservedDraft.
    const awayFail = storeA.getState().dispatch({
      type: 'settleMutation',
      settlement: { opID, ok: false, status: 412, message: 'Changed remotely' },
    });
    expect(awayFail).toEqual([{ kind: 'refetchEvent', eventID: 'evt-away' }]);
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
