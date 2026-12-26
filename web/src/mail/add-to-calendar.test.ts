import { describe, expect, it } from 'vitest';
import { buildMailCalendarSeed, formatMailCalendarSender } from './add-to-calendar';

describe('Mail Add to calendar seed', () => {
  it('formats sender display name with address fallback and omits empty senders', () => {
    expect(formatMailCalendarSender({ name: 'Alice Mercer', address: 'alice@example.test' })).toBe(
      'Alice Mercer',
    );
    expect(formatMailCalendarSender({ name: '  Alice Mercer  ', address: ' alice@example.test ' })).toBe(
      'Alice Mercer',
    );
    expect(formatMailCalendarSender({ name: '', address: 'alice@example.test' })).toBe(
      'alice@example.test',
    );
    expect(formatMailCalendarSender({ name: 'Alice Mercer', address: '' })).toBe('Alice Mercer');
    expect(formatMailCalendarSender(null)).toBeUndefined();
    expect(formatMailCalendarSender(undefined)).toBeUndefined();
    expect(formatMailCalendarSender({ name: '   ', address: '   ' })).toBeUndefined();
  });

  it('carries private linkedEmail metadata and never leaks sender, snippet, or body into description', () => {
    expect(
      buildMailCalendarSeed({
        id: 'msg_01abc',
        subject: '  Quarterly design review  ',
        from: { name: 'Rowan Park', address: 'rowan@grove.example' },
        sent_at: '2027-03-14T08:00:00Z',
      }),
    ).toEqual({
      title: 'Quarterly design review',
      linkedEmail: {
        message_id: 'msg_01abc',
        subject: 'Quarterly design review',
        sender: 'Rowan Park',
        sent_at: '2027-03-14T08:00:00Z',
      },
    });

    expect(
      buildMailCalendarSeed({
        id: 'msg_02def',
        subject: '   ',
        from: { name: '', address: 'rowan@grove.example' },
        received_at: '2027-03-14T09:00:00Z',
      }),
    ).toEqual({
      title: '(No subject)',
      linkedEmail: {
        message_id: 'msg_02def',
        subject: '(No subject)',
        sender: 'rowan@grove.example',
        sent_at: '2027-03-14T09:00:00Z',
      },
    });

    expect(buildMailCalendarSeed({ subject: undefined, from: null })).toEqual({
      title: '(No subject)',
    });

    // Even if a full message object with body/snippet is passed, description stays empty
    // and body/snippet/URLs are never carried into the Calendar seed.
    const fullMessage = {
      id: 'msg_secret_123',
      subject: 'Budget sign-off',
      from: { name: 'Dana', address: 'dana@grove.example' },
      snippet: 'Private snippet text',
      text_body: 'Confidential body text https://outpost.local/mail/msg_secret_123',
    };
    const seed = buildMailCalendarSeed(fullMessage);
    expect(seed).toEqual({
      title: 'Budget sign-off',
      linkedEmail: {
        message_id: 'msg_secret_123',
        subject: 'Budget sign-off',
        sender: 'Dana',
      },
    });
    expect(seed.description).toBeUndefined();
    expect(JSON.stringify(seed)).not.toContain('Private snippet');
    expect(JSON.stringify(seed)).not.toContain('Confidential body');
    expect(JSON.stringify(seed)).not.toContain('http');
  });

  it('merges inferred calendar suggestion fields while keeping description empty', () => {
    const timedSeed = buildMailCalendarSeed(
      {
        id: 'msg_timed',
        subject: 'Architecture sync',
        from: { name: 'Priya Nair', address: 'priya@grove.example' },
        sent_at: '2026-12-09T15:00:00Z',
      },
      {
        start: '2026-12-15T07:00:00',
        end: '2026-12-15T08:30:00',
        timezone: 'America/Los_Angeles',
        url: 'https://us02web.zoom.us/j/81234567890',
        url_kind: 'conferencing',
        location: 'Building 2, Room 305',
        inferred: true,
      },
    );
    expect(timedSeed).toEqual({
      title: 'Architecture sync',
      start: '2026-12-15T07:00:00',
      end: '2026-12-15T08:30:00',
      timezone: 'America/Los_Angeles',
      url: 'https://us02web.zoom.us/j/81234567890',
      location: 'Building 2, Room 305',
      inferred: true,
      linkedEmail: {
        message_id: 'msg_timed',
        subject: 'Architecture sync',
        sender: 'Priya Nair',
        sent_at: '2026-12-09T15:00:00Z',
      },
    });
    expect(timedSeed.description).toBeUndefined();

    const allDaySeed = buildMailCalendarSeed(
      { id: 'msg_allday', subject: 'Summit keynote' },
      {
        start: '2026-12-20',
        end: '2026-12-21',
        all_day: true,
        timezone: 'America/Los_Angeles',
        url: 'https://events.example.com/2026-summit',
        url_kind: 'link',
        inferred: true,
      },
    );
    expect(allDaySeed.allDay).toBe(true);
    expect(allDaySeed.timezone).toBeUndefined();
    expect(allDaySeed.inferred).toBe(true);
    expect(allDaySeed.description).toBeUndefined();

    const emptySuggestionSeed = buildMailCalendarSeed(
      { id: 'msg_empty', subject: 'Hello' },
      { inferred: false },
    );
    expect(emptySuggestionSeed.inferred).toBeUndefined();
    expect(emptySuggestionSeed.start).toBeUndefined();
  });

  it('carries subject-inferred location_suggestion as an opt-in chip without pre-filling location, while explicit location wins', () => {
    const subjectOnlySeed = buildMailCalendarSeed(
      { id: 'msg_subj', subject: 'Coffee @ Victrola' },
      {
        location_suggestion: 'Victrola',
        inferred: true,
      },
    );
    expect(subjectOnlySeed.location).toBeUndefined();
    expect(subjectOnlySeed.locationSuggestion).toBe('Victrola');
    expect(subjectOnlySeed.inferred).toBe(true);

    // Explicit body Location: line keeps pre-filling location directly without a suggestion chip.
    const explicitBodyLocationSeed = buildMailCalendarSeed(
      { id: 'msg_explicit', subject: 'Coffee @ Victrola' },
      {
        location: '411 15th Ave E, Seattle, WA',
        location_suggestion: 'Victrola',
        inferred: true,
      },
    );
    expect(explicitBodyLocationSeed.location).toBe('411 15th Ave E, Seattle, WA');
    expect(explicitBodyLocationSeed.locationSuggestion).toBeUndefined();
    expect(explicitBodyLocationSeed.inferred).toBe(true);
  });
});
