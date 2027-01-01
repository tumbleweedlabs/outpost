/** @jest-environment node */
import { parseIcalendarRecurrenceData, resolveNormalizedRecurrence } from './ical-recurrence';

describe('calendar-primitives/ical-recurrence', () => {
  it('returns empty recurrence data for null, undefined, or empty iCalendar input', () => {
    expect(parseIcalendarRecurrenceData(null)).toEqual({
      masterRRule: null,
      excludedDates: [],
      overrides: [],
    });
    expect(parseIcalendarRecurrenceData(undefined)).toEqual({
      masterRRule: null,
      excludedDates: [],
      overrides: [],
    });
    expect(parseIcalendarRecurrenceData('')).toEqual({
      masterRRule: null,
      excludedDates: [],
      overrides: [],
    });
  });

  it('extracts master RRULE and ignores RRULEs/properties inside VTIMEZONE and VALARM', () => {
    const ics = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'BEGIN:VTIMEZONE',
      'TZID:America/New_York',
      'BEGIN:DAYLIGHT',
      'DTSTART:19700308T020000',
      'RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=2SU',
      'END:DAYLIGHT',
      'END:VTIMEZONE',
      'BEGIN:VEVENT',
      'UID:standup@example.test',
      'DTSTART;TZID=America/New_York:20261207T090000',
      'DTEND;TZID=America/New_York:20261207T093000',
      'RRULE:FREQ=WEEKLY;BYDAY=MO,WE,FR',
      'SUMMARY:Team Standup',
      'BEGIN:VALARM',
      'ACTION:DISPLAY',
      'TRIGGER:-PT10M',
      'SUMMARY:Alarm Summary Should Be Ignored',
      'DESCRIPTION:Alarm Description Should Be Ignored',
      'END:VALARM',
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n');

    expect(parseIcalendarRecurrenceData(ics)).toEqual({
      masterRRule: 'FREQ=WEEKLY;BYDAY=MO,WE,FR',
      excludedDates: [],
      overrides: [],
    });
  });

  it('parses single, comma-separated, date-only, and timezone-aware EXDATE values without duplicates', () => {
    const ics = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'BEGIN:VEVENT',
      'UID:exdate-series@example.test',
      'DTSTART;TZID=America/New_York:20261207T090000',
      'RRULE:FREQ=WEEKLY;BYDAY=MO',
      'EXDATE;TZID="America/New_York":20261214T090000,20261221T090000',
      'EXDATE:20261221T140000Z',
      'EXDATE;VALUE=DATE:20261228',
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n');

    expect(parseIcalendarRecurrenceData(ics)).toEqual({
      masterRRule: 'FREQ=WEEKLY;BYDAY=MO',
      excludedDates: ['2026-12-14T14:00:00Z', '2026-12-21T14:00:00Z', '2026-12-28'],
      overrides: [],
    });
  });

  it('unfolds CRLF+space, LF+space, and CRLF+tab folded lines across RRULE, EXDATE, and override fields', () => {
    const ics = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'BEGIN:VEVENT',
      'UID:folded@example.test',
      'DTSTART:20261207T140000Z',
      'RRULE:FREQ=WEEKLY;',
      ' BYDAY=MO,TU,',
      '\tWE',
      'EXDATE:20261214T140000Z,',
      ' 20261215T140000Z',
      'END:VEVENT',
      'BEGIN:VEVENT',
      'UID:folded@example.test',
      'RECURRENCE-ID:20261216T140000Z',
      'DTSTART:20261216T160000Z',
      'DTEND:20261216T170000Z',
      'SUMMARY:Long Folded ',
      ' Title\\, With Escapes',
      'DESCRIPTION:Line one\\nLine',
      '\t two\\; done\\\\ok',
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n');

    const parsed = parseIcalendarRecurrenceData(ics);
    expect(parsed.masterRRule).toBe('FREQ=WEEKLY;BYDAY=MO,TU,WE');
    expect(parsed.excludedDates).toEqual([
      '2026-12-14T14:00:00Z',
      '2026-12-15T14:00:00Z',
      '2026-12-16T14:00:00Z',
    ]);
    expect(parsed.overrides).toEqual([
      {
        recurrenceId: '2026-12-16T14:00:00Z',
        cancelled: false,
        start: '2026-12-16T16:00:00Z',
        end: '2026-12-16T17:00:00Z',
        wallStart: '2026-12-16T16:00:00',
        wallEnd: '2026-12-16T17:00:00',
        timezone: 'UTC',
        allDay: false,
        summary: 'Long Folded Title, With Escapes',
        location: null,
        description: 'Line one\nLine two; done\\ok',
        attendees: null,
      },
    ]);
  });

  it('extracts timezone-aware DTSTART/DTEND and non-cancelled RECURRENCE-ID overrides across DST, all-day, and floating values', () => {
    const ics = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'BEGIN:VEVENT',
      'UID:tz-override@example.test',
      'DTSTART;TZID=America/New_York:20260706T090000',
      'DTEND;TZID=America/New_York:20260706T100000',
      'RRULE:FREQ=WEEKLY;BYDAY=MO',
      'END:VEVENT',
      // Summer EDT (UTC-4) override with quoted CN containing semicolon and colon
      'BEGIN:VEVENT',
      'UID:tz-override@example.test',
      'RECURRENCE-ID;TZID=America/New_York:20260713T090000',
      'DTSTART;TZID=America/New_York:20260714T113000',
      'DTEND;TZID=America/New_York:20260714T123000',
      'SUMMARY:Moved Summer Sync',
      'LOCATION:Room 4B\\, North Wing',
      'ATTENDEE;CN="Doe; Jane: Lead";PARTSTAT=ACCEPTED:mailto:jane@example.test',
      'ATTENDEE;CN=Bob:MAILTO:bob@example.test',
      'ATTENDEE:mailto:BOB@example.test',
      'BEGIN:VALARM',
      'ACTION:DISPLAY',
      'SUMMARY:Do Not Clobber Override Summary',
      'END:VALARM',
      'END:VEVENT',
      // All-day override
      'BEGIN:VEVENT',
      'UID:tz-override@example.test',
      'RECURRENCE-ID;VALUE=DATE:20260720',
      'DTSTART;VALUE=DATE:20260721',
      'DTEND;VALUE=DATE:20260722',
      'SUMMARY:Offsite Day',
      'END:VEVENT',
      // Floating time override without DTEND
      'BEGIN:VEVENT',
      'UID:tz-override@example.test',
      'RECURRENCE-ID:20260727T090000',
      'DTSTART:20260728T100000',
      'SUMMARY:Floating Check-in',
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\n');

    const parsed = parseIcalendarRecurrenceData(ics);
    expect(parsed.masterRRule).toBe('FREQ=WEEKLY;BYDAY=MO');
    expect(parsed.excludedDates).toEqual([
      '2026-07-13T13:00:00Z',
      '2026-07-20',
      '2026-07-27T09:00:00',
    ]);
    expect(parsed.overrides).toEqual([
      {
        recurrenceId: '2026-07-13T13:00:00Z',
        cancelled: false,
        start: '2026-07-14T15:30:00Z',
        end: '2026-07-14T16:30:00Z',
        wallStart: '2026-07-14T11:30:00',
        wallEnd: '2026-07-14T12:30:00',
        timezone: 'America/New_York',
        allDay: false,
        summary: 'Moved Summer Sync',
        location: 'Room 4B, North Wing',
        description: null,
        attendees: ['Doe; Jane: Lead', 'jane@example.test', 'Bob', 'bob@example.test'],
      },
      {
        recurrenceId: '2026-07-20',
        cancelled: false,
        start: '2026-07-21',
        end: '2026-07-22',
        wallStart: '2026-07-21',
        wallEnd: '2026-07-22',
        timezone: '',
        allDay: true,
        summary: 'Offsite Day',
        location: null,
        description: null,
        attendees: null,
      },
      {
        recurrenceId: '2026-07-27T09:00:00',
        cancelled: false,
        start: '2026-07-28T10:00:00',
        end: '',
        wallStart: '2026-07-28T10:00:00',
        wallEnd: '',
        timezone: '',
        allDay: false,
        summary: 'Floating Check-in',
        location: null,
        description: null,
        attendees: null,
      },
    ]);
  });

  it('excludes cancelled RECURRENCE-ID overrides without emitting them in overrides', () => {
    const ics = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'BEGIN:VEVENT',
      'UID:cancelled-override@example.test',
      'DTSTART:20261207T140000Z',
      'RRULE:FREQ=WEEKLY;BYDAY=MO',
      'END:VEVENT',
      'BEGIN:VEVENT',
      'UID:cancelled-override@example.test',
      'RECURRENCE-ID:20261214T140000Z',
      'DTSTART:20261214T140000Z',
      'STATUS:CANCELLED',
      'SUMMARY:Cancelled Occurrence',
      'END:VEVENT',
      'BEGIN:VEVENT',
      'UID:cancelled-override@example.test',
      'RECURRENCE-ID;TZID=America/New_York:20261221T090000',
      'DTSTART;TZID=America/New_York:20261222T090000',
      'DTEND;TZID=America/New_York:20261222T100000',
      'STATUS:CONFIRMED',
      'SUMMARY:Rescheduled Occurrence',
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n');

    const parsed = parseIcalendarRecurrenceData(ics);
    expect(parsed.excludedDates).toEqual(['2026-12-14T14:00:00Z', '2026-12-21T14:00:00Z']);
    expect(parsed.overrides).toHaveLength(1);
    expect(parsed.overrides[0]).toMatchObject({
      recurrenceId: '2026-12-21T14:00:00Z',
      cancelled: false,
      start: '2026-12-22T14:00:00Z',
      end: '2026-12-22T15:00:00Z',
      summary: 'Rescheduled Occurrence',
    });
  });

  it('resolves normalized recurrence rules with monthly ordinal weekday metadata', () => {
    expect(
      resolveNormalizedRecurrence(
        null,
        null,
        'BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nRRULE:FREQ=MONTHLY;BYDAY=-1FR\r\nEND:VEVENT\r\nEND:VCALENDAR',
      ),
    ).toEqual({
      frequency: 'monthly',
      monthly_by: 'weekday',
      monthly_by_ordinal: -1,
      monthly_by_weekday: 'FR',
    });

    expect(
      resolveNormalizedRecurrence(
        { frequency: 'monthly', monthly_by: 'weekday' },
        'FREQ=MONTHLY;BYDAY=2TU',
      ),
    ).toEqual({
      frequency: 'monthly',
      monthly_by: 'weekday',
      monthly_by_ordinal: 2,
      monthly_by_weekday: 'TU',
    });

    expect(resolveNormalizedRecurrence({ frequency: 'none' }, null, null)).toBeNull();
  });

  it('unwinds nested component stack on mismatched END tags and missing END:VALARM before END:VEVENT', () => {
    const ics = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'BEGIN:VTIMEZONE',
      'TZID:America/New_York',
      'BEGIN:STANDARD',
      'BEGIN:X-UNCLOSED',
      'END:STANDARD',
      'END:VTIMEZONE',
      'BEGIN:VEVENT',
      'UID:unclosed-alarm@example.test',
      'DTSTART:20261207T140000Z',
      'RRULE:FREQ=WEEKLY;BYDAY=MO',
      'EXDATE:20261214T140000Z',
      'BEGIN:VALARM',
      'ACTION:DISPLAY',
      'SUMMARY:Ignored Alarm Summary',
      'END:VEVENT',
      'BEGIN:VEVENT',
      'UID:unclosed-alarm@example.test',
      'RECURRENCE-ID:20261221T140000Z',
      'DTSTART:20261222T150000Z',
      'DTEND:20261222T160000Z',
      'SUMMARY:Still Parsed After Unclosed VALARM',
      'BEGIN:VALARM',
      'ACTION:DISPLAY',
      'SUMMARY:Ignored Override Alarm',
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n');

    const parsed = parseIcalendarRecurrenceData(ics);
    expect(parsed.masterRRule).toBe('FREQ=WEEKLY;BYDAY=MO');
    expect(parsed.excludedDates).toEqual(['2026-12-14T14:00:00Z', '2026-12-21T14:00:00Z']);
    expect(parsed.overrides).toHaveLength(1);
    expect(parsed.overrides[0]).toMatchObject({
      recurrenceId: '2026-12-21T14:00:00Z',
      start: '2026-12-22T15:00:00Z',
      end: '2026-12-22T16:00:00Z',
      summary: 'Still Parsed After Unclosed VALARM',
    });
  });

  it('falls back to the first colon when a property header contains an unbalanced quote', () => {
    const ics = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'BEGIN:VEVENT',
      'UID:unbalanced-quote@example.test',
      'DTSTART;TZID=America/New_York:20261207T090000',
      'RRULE:FREQ=WEEKLY;BYDAY=MO',
      'EXDATE;TZID="America/New_York:20261214T090000',
      'END:VEVENT',
      'BEGIN:VEVENT',
      'UID:unbalanced-quote@example.test',
      'RECURRENCE-ID:20261221T140000Z',
      'DTSTART:20261222T140000Z',
      'ATTENDEE;CN="Jane:mailto:jane@example.test',
      'SUMMARY:Fallback Attendee',
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n');

    const parsed = parseIcalendarRecurrenceData(ics);
    expect(parsed.excludedDates).toEqual(['2026-12-14T14:00:00Z', '2026-12-21T14:00:00Z']);
    expect(parsed.overrides).toHaveLength(1);
    expect(parsed.overrides[0]?.attendees).toEqual(['Jane', 'jane@example.test']);
  });
});
