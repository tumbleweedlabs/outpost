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
});
