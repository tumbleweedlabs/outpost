import { expect, it } from 'vitest';
import { compactTimeRange, eventRange, createCalendarClock, layoutDayStrips, layoutTimedEvents, scheduleEvents, stepDate, visibleDays, type CalendarEvent, type CalendarResource } from './dates';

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
