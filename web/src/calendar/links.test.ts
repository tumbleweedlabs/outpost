import { describe, expect, it } from 'vitest';
import {
  displayLinkText,
  findMeetingLink,
  isMeetingURL,
  linkHost,
  meetingProvider,
  safeHttpURL,
  splitTextLinks,
} from './links';

describe('safeHttpURL', () => {
  it('accepts http and https URLs and rejects unsafe schemes or credentials', () => {
    expect(safeHttpURL('https://example.com/agenda')).toBe('https://example.com/agenda');
    expect(safeHttpURL('HTTP://Example.COM/Path?a=1#top')).toBe('http://example.com/Path?a=1#top');
    expect(safeHttpURL('  https://zoom.us/j/12345  ')).toBe('https://zoom.us/j/12345');

    for (const unsafe of [
      '',
      '   ',
      'javascript:alert(1)',
      'JAVASCRIPT:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'vbscript:msgbox(1)',
      'file:///etc/passwd',
      'mailto:ada@example.com',
      'tel:+1-555-0100',
      'zoommtg://zoom.us/join?confno=123',
      'msteams://teams.microsoft.com/l/meetup-join/123',
      '//evil.example/path',
      'https://meet.google.com@evil.example/abc-defg-hij',
      'https://user:pass@zoom.us/j/123',
      'https:///missing-host',
      'https://example.com/has space',
      'https://example.com/has\nnewline',
      'example.com/no-scheme',
    ]) {
      expect(safeHttpURL(unsafe), unsafe).toBeUndefined();
    }
  });
});

describe('splitTextLinks', () => {
  it('finds http(s) links and preserves surrounding text verbatim', () => {
    const input =
      'Agenda: https://example.com/doc. Backup: http://notes.example.test/1, then done!';
    const segments = splitTextLinks(input);
    expect(segments).toEqual([
      { kind: 'text', text: 'Agenda: ' },
      { kind: 'link', text: 'https://example.com/doc', href: 'https://example.com/doc' },
      { kind: 'text', text: '. Backup: ' },
      { kind: 'link', text: 'http://notes.example.test/1', href: 'http://notes.example.test/1' },
      { kind: 'text', text: ', then done!' },
    ]);
    expect(segments.map((s) => s.text).join('')).toBe(input);
  });

  it('handles angle brackets, quotes, and balanced vs unbalanced parentheses', () => {
    const input =
      'Join <https://teams.microsoft.com/l/meetup-join/19%3ameeting_abc/0?context=%7b%22Tid%22%3a%221%22%7d> ' +
      'and read (https://en.wikipedia.org/wiki/Outpost_(software)) or [https://example.com/a].';
    const segments = splitTextLinks(input);
    const links = segments.filter((s) => s.kind === 'link');
    expect(links.map((l) => l.text)).toEqual([
      'https://teams.microsoft.com/l/meetup-join/19%3ameeting_abc/0?context=%7b%22Tid%22%3a%221%22%7d',
      'https://en.wikipedia.org/wiki/Outpost_(software)',
      'https://example.com/a',
    ]);
    expect(segments.map((s) => s.text).join('')).toBe(input);
  });

  it('keeps non-http schemes, bare domains, and malformed URLs as plain text', () => {
    const input =
      'Call tel:+15550100 or mailto:ada@example.com or javascript:alert(1) or data:text/html,hi ' +
      'or javascript:https://evil.example/x or foohttps://evil.example/y or example.com/plain or https://user:pass@evil.example/a.';
    const segments = splitTextLinks(input);
    expect(segments).toEqual([{ kind: 'text', text: input }]);
  });

  it('links URLs preceded by label colons like Zoom:https://...', () => {
    const input = 'Zoom:https://us02web.zoom.us/j/123456789';
    const segments = splitTextLinks(input);
    expect(segments).toEqual([
      { kind: 'text', text: 'Zoom:' },
      {
        kind: 'link',
        text: 'https://us02web.zoom.us/j/123456789',
        href: 'https://us02web.zoom.us/j/123456789',
      },
    ]);
  });

  it('returns an empty list for empty text', () => {
    expect(splitTextLinks('')).toEqual([]);
  });
});

describe('meetingProvider & isMeetingURL', () => {
  it('recognizes Zoom, Google Meet, Microsoft Teams, Webex, and Jitsi links', () => {
    const cases: [string, ReturnType<typeof meetingProvider>][] = [
      ['https://zoom.us/j/12345678901?pwd=abc', 'zoom'],
      ['https://us06web.zoom.us/j/81234567890', 'zoom'],
      ['https://acme.zoom.com/my/designroom', 'zoom'],
      ['https://acme.zoomgov.com/w/987654321', 'zoom'],
      ['https://us02web.zoom.us/wc/join/123456789', 'zoom'],
      ['https://meet.google.com/abc-defg-hij', 'google-meet'],
      ['https://meet.google.com/lookup/abcdef1234', 'google-meet'],
      ['https://g.co/meet/team-sync', 'google-meet'],
      ['https://teams.microsoft.com/l/meetup-join/19%3ameeting_xyz/0?context=%7b%7d', 'teams'],
      ['https://teams.live.com/meet/93847293847', 'teams'],
      ['https://teams.cloud.microsoft/l/meetup-join/19%3ameeting_cloud/0', 'teams'],
      ['https://teams.cloud.microsoft/meet/123456789', 'teams'],
      ['https://gov.teams.microsoft.us/l/meetup-join/19%3ameeting_gov/0', 'teams'],
      ['https://acme.webex.com/meet/alice', 'webex'],
      ['https://acme.webex.com/acme/j.php?MTID=m1234', 'webex'],
      ['https://meetingsamer.webex.com/join/room1', 'webex'],
      ['https://meet.jit.si/OutpostStandup', 'jitsi'],
      ['https://8x8.vc/acme/DailySync', 'jitsi'],
    ];

    for (const [href, provider] of cases) {
      expect(meetingProvider(href), href).toBe(provider);
      expect(isMeetingURL(href), href).toBe(true);
    }
  });

  it('rejects plain URLs, marketing pages, and spoofed hostnames', () => {
    const nonMeetings = [
      'https://example.com/agenda',
      'https://meet.example.test/team',
      'https://zoom.us/',
      'https://zoom.us/pricing',
      'https://support.zoom.us/hc/en-us/articles/123',
      'https://zoom.us.evil.example/j/12345',
      'https://notzoom.us/j/12345',
      'https://meet.google.com/',
      'https://meet.google.com/about/',
      'https://meet.google.com.evil.example/abc-defg-hij',
      'https://evil.example/?r=https://meet.google.com/abc-defg-hij',
      'https://teams.microsoft.com/',
      'https://teams.microsoft.com.evil.example/meet/123',
      'https://www.webex.com/pricing.html',
      'https://webex.com.evil.example/meet/alice',
      'https://meet.jit.si/',
      'https://8x8.vc/only-tenant',
      'https://meet.jit.si.evil.example/room',
      'https://meet.google.com@evil.example/abc-defg-hij',
      'javascript:alert(1)',
    ];

    for (const href of nonMeetings) {
      expect(meetingProvider(href), href).toBeUndefined();
      expect(isMeetingURL(href), href).toBe(false);
    }
  });
});

describe('findMeetingLink', () => {
  it('prefers explicit conference_url, even for custom self-hosted domains', () => {
    expect(
      findMeetingLink({
        conference_url: 'https://video.selfhosted.test/room-42',
        url: 'https://zoom.us/j/111111111',
        location: 'https://meet.google.com/abc-defg-hij',
        description: 'https://meet.jit.si/fallback',
      }),
    ).toEqual({
      href: 'https://video.selfhosted.test/room-42',
      source: 'conference',
      provider: undefined,
    });
  });

  it('ignores an unsafe conference_url and falls back to recognized meeting links', () => {
    expect(
      findMeetingLink({
        conference_url: 'javascript:alert(1)',
        url: 'https://example.com/agenda',
        location: 'Room 4 / https://us02web.zoom.us/j/555666777',
        description: 'Notes: https://meet.jit.si/backup',
      }),
    ).toEqual({
      href: 'https://us02web.zoom.us/j/555666777',
      source: 'location',
      provider: 'zoom',
    });
  });

  it('treats a plain event URL as non-meeting and checks location then description', () => {
    expect(
      findMeetingLink({
        url: 'https://example.com/agenda',
        location: 'Room 4',
        description:
          'Dial in at https://meet.google.com/xyz-abcd-efg after reading https://example.com/brief.',
      }),
    ).toEqual({
      href: 'https://meet.google.com/xyz-abcd-efg',
      source: 'description',
      provider: 'google-meet',
    });

    expect(
      findMeetingLink({
        url: 'https://example.com/agenda',
        location: 'Room 4',
        description: 'See https://example.com/brief',
      }),
    ).toBeUndefined();
  });

  it('recognizes a meeting URL directly in the url field', () => {
    expect(
      findMeetingLink({
        url: 'https://meet.jit.si/DesignCritique',
      }),
    ).toEqual({
      href: 'https://meet.jit.si/DesignCritique',
      source: 'url',
      provider: 'jitsi',
    });
  });
});

describe('linkHost & displayLinkText', () => {
  it('exposes the ASCII/punycode host and flags IDN homographs in display text', () => {
    const ascii = 'https://video.selfhosted.test/arch';
    expect(linkHost(ascii)).toBe('video.selfhosted.test');
    expect(displayLinkText(ascii, safeHttpURL(ascii)!)).toBe(ascii);

    // Cyrillic "а" (U+0430) in exаmple.com encodes to punycode xn--exmple-4nf.com.
    const homograph = 'https://ex\u0430mple.com/login';
    const safe = safeHttpURL(homograph)!;
    expect(linkHost(safe)).toBe('xn--exmple-4nf.com');
    expect(displayLinkText(homograph, safe)).toBe('https://xn--exmple-4nf.com/login');
  });
});
