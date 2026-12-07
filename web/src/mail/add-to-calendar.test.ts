import { describe, expect, it } from 'vitest';
import { buildMailCalendarSeed, formatMailCalendarDescription } from './add-to-calendar';

describe('Mail Add to calendar seed', () => {
  it('formats sender name and address, deduplicating identical name/address and omitting missing senders', () => {
    expect(formatMailCalendarDescription({ name: 'Alice Mercer', address: 'alice@example.test' })).toBe(
      'From: Alice Mercer <alice@example.test>',
    );
    expect(formatMailCalendarDescription({ name: '  Alice Mercer  ', address: ' alice@example.test ' })).toBe(
      'From: Alice Mercer <alice@example.test>',
    );
    expect(formatMailCalendarDescription({ name: '', address: 'alice@example.test' })).toBe(
      'From: alice@example.test',
    );
    expect(formatMailCalendarDescription({ name: 'Alice@Example.Test', address: 'alice@example.test' })).toBe(
      'From: alice@example.test',
    );
    expect(formatMailCalendarDescription({ name: 'Alice Mercer', address: '' })).toBe('From: Alice Mercer');
    expect(formatMailCalendarDescription(null)).toBeUndefined();
    expect(formatMailCalendarDescription(undefined)).toBeUndefined();
    expect(formatMailCalendarDescription({ name: '   ', address: '   ' })).toBeUndefined();
  });

  it('trims subject, falls back to (No subject), and carries strictly subject + sender only', () => {
    expect(
      buildMailCalendarSeed({
        subject: '  Quarterly design review  ',
        from: { name: 'Rowan Park', address: 'rowan@grove.example' },
      }),
    ).toEqual({
      title: 'Quarterly design review',
      description: 'From: Rowan Park <rowan@grove.example>',
    });

    expect(
      buildMailCalendarSeed({
        subject: '   ',
        from: { name: '', address: 'rowan@grove.example' },
      }),
    ).toEqual({
      title: '(No subject)',
      description: 'From: rowan@grove.example',
    });

    expect(buildMailCalendarSeed({ subject: undefined, from: null })).toEqual({
      title: '(No subject)',
    });

    // Even if a full message object with body/snippet/id is passed, only subject + sender are emitted.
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
      description: 'From: Dana <dana@grove.example>',
    });
    expect(JSON.stringify(seed)).not.toContain('Private snippet');
    expect(JSON.stringify(seed)).not.toContain('Confidential body');
    expect(JSON.stringify(seed)).not.toContain('msg_secret_123');
    expect(JSON.stringify(seed)).not.toContain('http');
  });
});
