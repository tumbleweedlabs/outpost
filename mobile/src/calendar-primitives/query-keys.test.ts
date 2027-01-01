/** @jest-environment node */
import {
  CALENDARS_QUERY_KEY as CALENDARS_MODULE_CALENDARS_KEY,
  PREFERENCES_QUERY_KEY as CALENDARS_MODULE_PREFERENCES_KEY,
} from './calendars';
import {
  CALENDAR_QUERY_KEYS,
  CALENDARS_QUERY_KEY,
  PREFERENCES_QUERY_KEY,
} from './query-keys';
import { CALENDAR_QUERY_KEYS as SCREEN_CALENDAR_QUERY_KEYS } from '../screens/calendar/query-keys';
import { TASKS_QUERY_KEYS } from '../tasks/query-keys';

describe('calendar-primitives/query-keys', () => {
  it('defines canonical Calendar, Calendars, and User Preferences query keys', () => {
    expect(CALENDARS_QUERY_KEY).toEqual(['calendar', 'calendars']);
    expect(PREFERENCES_QUERY_KEY).toEqual(['me', 'preferences']);
    expect(CALENDAR_QUERY_KEYS.root).toEqual(['calendar']);
    expect(CALENDAR_QUERY_KEYS.calendars).toBe(CALENDARS_QUERY_KEY);
    expect(CALENDAR_QUERY_KEYS.preferences).toBe(PREFERENCES_QUERY_KEY);
    expect(CALENDAR_QUERY_KEYS.tasksRoot).toBe(TASKS_QUERY_KEYS.root);
    expect(CALENDAR_QUERY_KEYS.eventDetailRoot('evt_1')).toEqual(['calendar', 'event', 'evt_1']);
    expect(CALENDAR_QUERY_KEYS.eventDetail('evt_1')).toEqual(['calendar', 'event', 'evt_1', '']);
    expect(CALENDAR_QUERY_KEYS.eventDetail('evt_1', '2026-12-21T14:00:00Z')).toEqual([
      'calendar',
      'event',
      'evt_1',
      '2026-12-21T14:00:00Z',
    ]);
    expect(CALENDAR_QUERY_KEYS.occurrences('2026-12-01', '2027-01-01', 'UTC')).toEqual([
      'calendar',
      'occurrences',
      '2026-12-01',
      '2027-01-01',
      'UTC',
    ]);
    expect(CALENDAR_QUERY_KEYS.birthdays('2026-12-01', '2026-12-31')).toEqual([
      'calendar-birthdays',
      '2026-12-01',
      '2026-12-31',
    ]);
    expect(CALENDAR_QUERY_KEYS.tasks('2026-12-01', '2026-12-31', 'UTC')).toEqual([
      'tasks',
      'calendar',
      '2026-12-01',
      '2026-12-31',
      'UTC',
    ]);
  });

  it('preserves backward-compatible re-exports from calendar-primitives/calendars and screens/calendar/query-keys', () => {
    expect(CALENDARS_MODULE_CALENDARS_KEY).toBe(CALENDARS_QUERY_KEY);
    expect(CALENDARS_MODULE_PREFERENCES_KEY).toBe(PREFERENCES_QUERY_KEY);
    expect(SCREEN_CALENDAR_QUERY_KEYS).toBe(CALENDAR_QUERY_KEYS);
  });
});
