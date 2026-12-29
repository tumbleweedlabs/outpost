import { describe, expect, it } from 'vitest';
import {
  buildRecurrencePatch,
  formatRecurrenceHistory,
  orderedWeekdays,
  toggleRecurrenceWeekday,
} from './recurrence-picker';

describe('recurrence-picker helpers', () => {
  it('orders weekdays according to calendar_week_start', () => {
    expect(orderedWeekdays('sunday').map((d) => d.code)).toEqual([
      'SU',
      'MO',
      'TU',
      'WE',
      'TH',
      'FR',
      'SA',
    ]);
    expect(orderedWeekdays('monday').map((d) => d.code)).toEqual([
      'MO',
      'TU',
      'WE',
      'TH',
      'FR',
      'SA',
      'SU',
    ]);
  });

  it('toggles weekdays in canonical Monday-Sunday order', () => {
    expect(toggleRecurrenceWeekday([], 'FR')).toEqual(['FR']);
    expect(toggleRecurrenceWeekday(['FR'], 'MO')).toEqual(['MO', 'FR']);
    expect(toggleRecurrenceWeekday(['MO', 'FR'], 'WE')).toEqual(['MO', 'WE', 'FR']);
    expect(toggleRecurrenceWeekday(['MO', 'WE', 'FR'], 'WE')).toEqual(['MO', 'FR']);
  });

  it('builds valid recurrence patches across frequency switches', () => {
    expect(
      buildRecurrencePatch(undefined, { frequency: 'weekly', interval: 2, weekdays: ['MO', 'TH'] }),
    ).toEqual({
      frequency: 'weekly',
      interval: 2,
      weekdays: ['MO', 'TH'],
    });
    // Switching from weekly to monthly drops weekdays.
    expect(
      buildRecurrencePatch(
        { frequency: 'weekly', interval: 2, weekdays: ['MO', 'TH'] },
        { frequency: 'monthly' },
      ),
    ).toEqual({
      frequency: 'monthly',
      interval: 2,
    });
    // Preserves show_days_before_due when switching between monthly and yearly, clears when requested.
    expect(
      buildRecurrencePatch(
        { frequency: 'monthly', interval: 1, show_days_before_due: 5 },
        { frequency: 'yearly' },
      ),
    ).toEqual({
      frequency: 'yearly',
      interval: 1,
      show_days_before_due: 5,
    });
    expect(
      buildRecurrencePatch(
        { frequency: 'monthly', interval: 1, show_days_before_due: 5 },
        { frequency: 'monthly', clearShowDays: true },
      ),
    ).toEqual({
      frequency: 'monthly',
      interval: 1,
    });
    expect(
      buildRecurrencePatch({ frequency: 'daily', interval: 1 }, { frequency: 'none' }),
    ).toEqual({
      frequency: 'none',
    });
  });

  it('formats recurring completion history footer text', () => {
    expect(formatRecurrenceHistory(0, undefined, () => 'Dec 2')).toBe('Done 0 times');
    expect(formatRecurrenceHistory(1, '2026-12-02T10:00:00Z', () => 'Dec 2')).toBe(
      'Done 1 time · last on Dec 2',
    );
    expect(formatRecurrenceHistory(14, '2026-12-02T10:00:00Z', () => '2 Dec')).toBe(
      'Done 14 times · last on 2 Dec',
    );
  });
});
