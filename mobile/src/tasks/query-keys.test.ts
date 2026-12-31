import { PREFERENCES_QUERY_KEY } from '../calendar-primitives/calendars';
import { TASKS_QUERY_KEYS as SCREEN_TASKS_QUERY_KEYS } from '../screens/tasks/query-keys';
import { todayDateKeyInTimeZone as screenTodayDateKeyInTimeZone } from '../screens/tasks/types';

import { TASKS_QUERY_KEYS, todayDateKeyInTimeZone } from './index';

describe('neutral mobile/src/tasks modules (#1686)', () => {
  it('keeps TASKS_QUERY_KEYS.preferences in sync with PREFERENCES_QUERY_KEY and preserves screen re-exports', () => {
    expect(TASKS_QUERY_KEYS.preferences).toEqual(PREFERENCES_QUERY_KEY);
    expect(SCREEN_TASKS_QUERY_KEYS).toBe(TASKS_QUERY_KEYS);
    expect(screenTodayDateKeyInTimeZone).toBe(todayDateKeyInTimeZone);
  });

  it('computes todayDateKeyInTimeZone using the requested IANA timezone', () => {
    const utcInstant = new Date('2026-12-20T02:30:00.000Z');
    expect(todayDateKeyInTimeZone('UTC', utcInstant)).toBe('2026-12-20');
    expect(todayDateKeyInTimeZone('America/New_York', utcInstant)).toBe('2026-12-19');
  });
});
