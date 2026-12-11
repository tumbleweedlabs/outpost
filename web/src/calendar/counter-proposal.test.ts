import { describe, expect, it } from 'vitest';
import {
  buildCounterProposalPayload,
  createCounterProposalDraft,
  switchCounterDraftScope,
  toggleCounterDraftAllDay,
  updateCounterDraftEnd,
  updateCounterDraftStart,
  validateCounterProposal,
} from './counter-proposal';

describe('counter-proposal form logic', () => {
  it('seeds timed drafts in the viewer time zone with Maybe selected by default', () => {
    const draft = createCounterProposalDraft(
      {
        start: '2030-01-15T15:00:00Z',
        end: '2030-01-15T16:30:00Z',
        allDay: false,
      },
      'America/New_York',
    );
    expect(draft).toEqual({
      start: '2030-01-15T10:00:00',
      end: '2030-01-15T11:30:00',
      allDay: false,
      timezone: 'America/New_York',
      status: 'tentative',
      comment: '',
      scope: 'occurrence',
    });
  });

  it('seeds all-day drafts with exclusive end dates', () => {
    const draft = createCounterProposalDraft(
      { start: '2030-05-10', end: '2030-05-12', allDay: true },
      'UTC',
    );
    expect(draft.allDay).toBe(true);
    expect(draft.start).toBe('2030-05-10');
    expect(draft.end).toBe('2030-05-12');
    expect(draft.status).toBe('tentative');

    const noEnd = createCounterProposalDraft({ start: '2030-05-10', allDay: true }, 'UTC');
    expect(noEnd.end).toBe('2030-05-11');
  });

  it('auto-shifts End when Start changes while preserving timed and all-day duration', () => {
    const timed = createCounterProposalDraft(
      { start: '2030-01-15T15:00:00Z', end: '2030-01-15T16:30:00Z', allDay: false },
      'UTC',
    );
    const shifted = updateCounterDraftStart(timed, '2030-01-15T17:00');
    expect(shifted.start).toBe('2030-01-15T17:00:00');
    expect(shifted.end).toBe('2030-01-15T18:30:00');

    // Preserved duration recovers after temporarily clearing start.
    const cleared = updateCounterDraftStart(shifted, '');
    expect(cleared.start).toBe('');
    expect(cleared.end).toBe('2030-01-15T18:30:00');
    const recovered = updateCounterDraftStart(cleared, '2030-01-16T09:00', 90 * 60_000);
    expect(recovered.start).toBe('2030-01-16T09:00:00');
    expect(recovered.end).toBe('2030-01-16T10:30:00');

    const allDay = createCounterProposalDraft(
      { start: '2030-05-10', end: '2030-05-13', allDay: true },
      'UTC',
    );
    const shiftedDays = updateCounterDraftStart(allDay, '2030-05-20');
    expect(shiftedDays.start).toBe('2030-05-20');
    expect(shiftedDays.end).toBe('2030-05-23');
  });

  it('toggles cleanly between timed and all-day proposals', () => {
    const timed = createCounterProposalDraft(
      { start: '2030-01-15T15:00:00Z', end: '2030-01-15T16:00:00Z', allDay: false },
      'UTC',
    );
    const asAllDay = toggleCounterDraftAllDay(timed, true);
    expect(asAllDay.allDay).toBe(true);
    expect(asAllDay.start).toBe('2030-01-15');
    expect(asAllDay.end).toBe('2030-01-16');

    const backToTimed = toggleCounterDraftAllDay(asAllDay, false);
    expect(backToTimed.allDay).toBe(false);
    expect(backToTimed.start).toBe('2030-01-15T09:00:00');
    expect(backToTimed.end).toBe('2030-01-15T10:00:00');
  });

  it('validates missing endpoints and end-before-start ranges', () => {
    const timed = createCounterProposalDraft(
      { start: '2030-01-15T15:00:00Z', end: '2030-01-15T16:00:00Z', allDay: false },
      'UTC',
    );
    expect(validateCounterProposal(timed)).toBeUndefined();

    const badEnd = updateCounterDraftEnd(timed, '2030-01-15T14:00');
    expect(validateCounterProposal(badEnd)).toEqual({
      field: 'end',
      message: 'The end time must be after the start time.',
    });

    const missingStart = { ...timed, start: '' };
    expect(validateCounterProposal(missingStart)).toEqual({
      field: 'start',
      message: 'Choose a proposed start time.',
    });

    const badAllDay = { ...toggleCounterDraftAllDay(timed, true), end: '2030-01-15' };
    expect(validateCounterProposal(badAllDay)).toEqual({
      field: 'end',
      message: 'The end date must be after the start date.',
    });
  });

  it('builds Mail and Calendar counter payloads with scope, timezone, calendar, and trimmed comment', () => {
    const timed = {
      ...createCounterProposalDraft(
        { start: '2030-01-15T15:00:00Z', end: '2030-01-15T16:00:00Z', allDay: false },
        'America/Los_Angeles',
      ),
      status: 'declined' as const,
      comment: '  Conflict with dentist  ',
    };

    expect(
      buildCounterProposalPayload(timed, {
        calendarID: 'cal-1',
        recurrenceID: '2030-01-15T15:00:00Z',
      }),
    ).toEqual({
      start: '2030-01-15T07:00:00',
      end: '2030-01-15T08:00:00',
      all_day: false,
      timezone: 'America/Los_Angeles',
      status: 'declined',
      comment: 'Conflict with dentist',
      calendar_id: 'cal-1',
      recurrence_id: '2030-01-15T15:00:00Z',
    });

    // Series scope omits recurrence_id; all-day omits timezone; blank comment is omitted.
    const seriesAllDay = {
      ...toggleCounterDraftAllDay(timed, true),
      scope: 'series' as const,
      comment: '   ',
    };
    expect(
      buildCounterProposalPayload(seriesAllDay, {
        recurrenceID: '2030-01-15T15:00:00Z',
      }),
    ).toEqual({
      start: '2030-01-15',
      end: '2030-01-16',
      all_day: true,
      status: 'declined',
    });
  });

  it('re-seeds times from the series master when switching from occurrence to all events', () => {
    const occurrenceDraft = {
      ...createCounterProposalDraft(
        { start: '2030-03-19T15:00:00Z', end: '2030-03-19T16:00:00Z', allDay: false },
        'UTC',
        'occurrence',
      ),
      status: 'declined' as const,
      comment: 'Shifting weekly slot',
    };

    const switched = switchCounterDraftScope(
      occurrenceDraft,
      'series',
      { start: '2030-01-15T15:00:00Z', end: '2030-01-15T16:00:00Z', allDay: false },
      'UTC',
    );
    expect(switched.scope).toBe('series');
    expect(switched.start).toBe('2030-01-15T15:00:00');
    expect(switched.end).toBe('2030-01-15T16:00:00');
    expect(switched.status).toBe('declined');
    expect(switched.comment).toBe('Shifting weekly slot');
  });
});
