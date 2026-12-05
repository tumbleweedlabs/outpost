import { expect, it } from 'vitest';
import { compactTimeRange, eventRange, createCalendarClock, layoutDayStrips, layoutTimedEvents, scheduleEvents, stepDate, todayForView, validateCalendarSearch, visibleDays, type CalendarEvent, type CalendarResource } from './dates';

const calendar: CalendarResource = {
  id: 'personal', name: 'Personal', slug: 'personal', color: '#3b82f6', hidden: false, dav_exposed: true, read_only: false, order: 0, etag: '1',
};

function event(summary: string, start: string, end: string): CalendarEvent {
  return { id: summary, calendar_id: calendar.id, summary, start, end, editable_start: true, recurring: false, etag: '1' };
}

it('keeps overlapping cards in separate columns and clips late cards at midnight', () => {
  const scheduled = scheduleEvents([
    event('A', '2027-03-14T09:00:00', '2027-03-14T10:00:00'),
    event('B', '2027-03-14T09:15:00', '2027-03-14T09:35:00'),
    event('C', '2027-03-14T23:50:00', '2027-03-14T23:50:00'),
  ], [calendar], (value) => value);

  expect(layoutTimedEvents(scheduled).map(({ column, columns, end }) => ({ column, columns, end }))).toEqual([
    { column: 0, columns: 2, end: 600 },
    { column: 1, columns: 2, end: 585 },
    { column: 0, columns: 1, end: 1440 },
  ]);
});

it('ends all-day strips before the exclusive end date on a Monday-starting week', () => {
  const days = visibleDays('2027-03-17', 'week', 'monday');
  const scheduled = scheduleEvents([
    event('Trip', '2027-03-15', '2027-03-17'),
    event('Overnight', '2027-03-16T23:00:00', '2027-03-17T00:00:00'),
  ], [calendar], (value) => value);

  expect(days[0]).toBe('2027-03-15');
  expect(layoutDayStrips(scheduled, days).map(({ start, end }) => [start, end])).toEqual([[0, 1]]);
  expect(scheduled[1]?.lastDay).toBe('2027-03-16');
});

it('shows three days from the chosen date and steps by three', () => {
  expect(visibleDays('2027-02-27', '3day', 'sunday')).toEqual(['2027-02-27', '2027-02-28', '2027-03-01']);
  expect(stepDate('2027-02-27', '3day', 1)).toBe('2027-03-02');
  expect(stepDate('2027-02-27', '3day', -1)).toBe('2027-02-24');
});

it('shows Monday through Friday in Work Week regardless of week start and steps by seven', () => {
  const workWeek = ['2027-03-15', '2027-03-16', '2027-03-17', '2027-03-18', '2027-03-19'];
  // Every weekday (Mon–Fri) resolves to the same Mon–Fri window under both Sunday and Monday week starts.
  for (const day of workWeek) {
    expect(visibleDays(day, 'work-week', 'sunday')).toEqual(workWeek);
    expect(visibleDays(day, 'work-week', 'monday')).toEqual(workWeek);
  }
  // Stepping forward and backward moves 7 days to the adjacent Mon–Fri work week.
  expect(stepDate('2027-03-17', 'work-week', 1)).toBe('2027-03-24');
  expect(stepDate('2027-03-17', 'work-week', -1)).toBe('2027-03-10');
  expect(visibleDays(stepDate('2027-03-17', 'work-week', 1), 'work-week', 'sunday')).toEqual([
    '2027-03-22', '2027-03-23', '2027-03-24', '2027-03-25', '2027-03-26',
  ]);
  expect(visibleDays(stepDate('2027-03-17', 'work-week', -1), 'work-week', 'sunday')).toEqual([
    '2027-03-08', '2027-03-09', '2027-03-10', '2027-03-11', '2027-03-12',
  ]);
  // Search param validation accepts work-week.
  expect(validateCalendarSearch({ view: 'work-week', date: '2027-03-17' })).toEqual({
    view: 'work-week', date: '2027-03-17',
  });
});

it('advances weekend Today and weekend dates in Work Week to the upcoming Monday–Friday week', () => {
  const upcoming = ['2027-03-15', '2027-03-16', '2027-03-17', '2027-03-18', '2027-03-19'];
  // Saturday (2027-03-13) and Sunday (2027-03-14) both show the upcoming Mon–Fri work week.
  expect(visibleDays('2027-03-13', 'work-week', 'sunday')).toEqual(upcoming);
  expect(visibleDays('2027-03-13', 'work-week', 'monday')).toEqual(upcoming);
  expect(visibleDays('2027-03-14', 'work-week', 'sunday')).toEqual(upcoming);
  expect(visibleDays('2027-03-14', 'work-week', 'monday')).toEqual(upcoming);

  // Clicking Today on Saturday or Sunday in Work Week lands on the upcoming Monday;
  // weekdays keep today's exact date, and other views always keep today unchanged.
  expect(todayForView('2027-03-13', 'work-week')).toBe('2027-03-15');
  expect(todayForView('2027-03-14', 'work-week')).toBe('2027-03-15');
  expect(todayForView('2027-03-17', 'work-week')).toBe('2027-03-17');
  expect(todayForView('2027-03-13', 'week')).toBe('2027-03-13');
  expect(todayForView('2027-03-14', 'day')).toBe('2027-03-14');
});

it('projects absolute times across DST while keeping floating times and dates unchanged', () => {
  const { project } = createCalendarClock('America/New_York');
  expect(project('2027-03-14T06:30:00Z')).toBe('2027-03-14T01:30:00');
  expect(project('2027-03-14T07:30:00Z')).toBe('2027-03-14T03:30:00');
  expect(project('2027-03-14T02:30:00')).toBe('2027-03-14T02:30:00');
  expect(project('2027-03-14')).toBe('2027-03-14');
});

it('nests a later overlapping event instead of squeezing it into a column', () => {
  const scheduled = scheduleEvents([
    event('Review', '2027-03-14T10:00:00', '2027-03-14T11:30:00'),
    event('Call', '2027-03-14T10:30:00', '2027-03-14T11:00:00'),
    event('Sync', '2027-03-14T10:40:00', '2027-03-14T11:00:00'),
  ], [calendar], (value) => value);

  expect(layoutTimedEvents(scheduled).map(({ column, columns, indent }) => ({ column, columns, indent }))).toEqual([
    { column: 0, columns: 1, indent: 0 },
    { column: 0, columns: 2, indent: 1 },
    { column: 1, columns: 2, indent: 1 },
  ]);
});

it('writes compact card times', () => {
  expect(compactTimeRange(600, 690, '12h')).toBe('10–11:30 AM');
  expect(compactTimeRange(720, 780, '12h')).toBe('12–1 PM');
  expect(compactTimeRange(690, 780, '12h')).toBe('11:30 AM–1 PM');
  expect(compactTimeRange(540, 630, '24h')).toBe('09:00–10:30');
});

it('writes an event range for its popover', () => {
  expect(eventRange('2027-03-09T10:00:00', '2027-03-09T11:30:00', '12h')).toEqual({ day: 'Tuesday, March 9', time: '10:00 – 11:30 AM' });
  expect(eventRange('2027-03-09T11:15:00', '2027-03-09T12:15:00', '12h')).toEqual({ day: 'Tuesday, March 9', time: '11:15 AM – 12:15 PM' });
  expect(eventRange('2027-03-09T10:00:00', '2027-03-09T11:30:00', '24h').time).toBe('10:00 – 11:30');
  expect(eventRange('2027-03-09T23:00:00', '2027-03-10T00:00:00', '12h').time).toBe('11:00 PM – 12:00 AM');
  expect(eventRange('2027-03-09', '2027-03-10', '12h')).toEqual({ day: 'Tuesday, March 9', time: 'All day' });
  expect(eventRange('2027-03-09', '2027-03-12', '12h').day).toBe('Tuesday, March 9 – Thursday, March 11');
  expect(eventRange('2027-03-09T22:00:00', '2027-03-10T09:00:00', '12h').day).toBe('Mar 9, 10:00 PM – Mar 10, 9:00 AM');
});
