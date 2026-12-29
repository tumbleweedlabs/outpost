import { describe, expect, it } from 'vitest';
import {
  clearPendingWebcalSubscription,
  extractRawWebcalParam,
  MAX_WEBCAL_URL_LENGTH,
  parseWebcal,
  peekPendingWebcalSubscription,
  queueWebcalSubscription,
  safeDecodeURIComponent,
  WEBCAL_HANDLER_PATH,
  webcalHandlerTemplate,
} from './webcal';

describe('parseWebcal', () => {
  it('normalizes valid webcal:// and webcals:// links to https://', () => {
    expect(parseWebcal('webcal://calendar.example.com/feed.ics')).toBe(
      'https://calendar.example.com/feed.ics',
    );
    expect(parseWebcal('WEBCAL://Calendar.Example.COM./team/holidays.ics?tz=UTC+2&k=v')).toBe(
      'https://calendar.example.com/team/holidays.ics?tz=UTC+2&k=v',
    );
    expect(parseWebcal('webcals://calendar.example.com:8443/feed.ics')).toBe(
      'https://calendar.example.com:8443/feed.ics',
    );
    expect(parseWebcal('WEBCALS://calendar.example.com:443/feed.ics')).toBe(
      'https://calendar.example.com/feed.ics',
    );
    expect(parseWebcal('  webcal://calendar.example.com/feed.ics  ')).toBe(
      'https://calendar.example.com/feed.ics',
    );
  });

  it('accepts public IP literals, named private DNS origins, and punycode hosts', () => {
    expect(parseWebcal('webcal://93.184.216.34/feed.ics')).toBe('https://93.184.216.34/feed.ics');
    expect(parseWebcal('webcal://[2606:4700::1111]:443/feed.ics')).toBe(
      'https://[2606:4700::1111]/feed.ics',
    );
    expect(parseWebcal('webcal://[::ffff:93.184.216.34]/feed.ics')).toBe(
      'https://[::ffff:5db8:d822]/feed.ics',
    );
    expect(parseWebcal('webcal://nas.lan.example:5232/calendars/team.ics')).toBe(
      'https://nas.lan.example:5232/calendars/team.ics',
    );
    expect(parseWebcal('webcal://café.example.com/feed.ics')).toBe(
      'https://xn--caf-dma.example.com/feed.ics',
    );
  });

  it('preserves percent-encoding without double-decoding', () => {
    expect(parseWebcal('webcal://calendar.example.com/my%20cal.ics?tag=%2520&plus=a+b')).toBe(
      'https://calendar.example.com/my%20cal.ics?tag=%2520&plus=a+b',
    );
  });

  it('rejects non-webcal schemes, opaque URIs, empty input, and missing hosts', () => {
    for (const invalid of [
      '',
      '   ',
      'https://calendar.example.com/feed.ics',
      'http://calendar.example.com/feed.ics',
      'javascript:alert(1)',
      'data:text/calendar,BEGIN:VCALENDAR',
      'file:///etc/passwd',
      'ftp://calendar.example.com/feed.ics',
      'mailto:alice@example.com',
      'calendar.example.com/feed.ics',
      'webcal:calendar.example.com/feed.ics',
      'webcal://',
      'webcals://',
      'webcal:///etc/passwd',
      'webcal:////evil.example.com/feed.ics',
      'webcal://\\evil.example.com/feed.ics',
      'webcal://:8443/feed.ics',
    ]) {
      expect(parseWebcal(invalid), invalid).toBeNull();
    }
  });

  it('rejects control characters, CRLF, whitespace, bidi overrides, credentials, backslashes, fragments, and invalid ports', () => {
    for (const invalid of [
      '\r\nwebcal://calendar.example.com/feed.ics',
      'webcal://calendar.example.com/feed.ics\r\nX-Injected: 1',
      'webcal://calendar.example.com/feed\u0000.ics',
      'webcal://calendar.example.com/feed\t.ics',
      'webcal://calendar.example.com/my feed.ics',
      'webcal://calendar.example.com/\u202efeed.ics',
      'webcal://user:pass@calendar.example.com/feed.ics',
      'webcal://user@calendar.example.com/feed.ics',
      'webcal://@calendar.example.com/feed.ics',
      'webcal://evil.example\\@calendar.example.com/feed.ics',
      'webcal://calendar.example.com\\feed.ics',
      'webcal://calendar.example.com/feed.ics#section',
      'webcal://calendar.example.com/feed.ics#',
      'webcal://calendar.example.com:0/feed.ics',
      'webcal://calendar.example.com:000/feed.ics',
      'webcal://calendar.example.com:99999/feed.ics',
      'webcal://calendar.example.com:abc/feed.ics',
      'webcal://calendar.example.com../feed.ics',
    ]) {
      expect(parseWebcal(invalid), invalid).toBeNull();
    }
  });

  it('rejects localhost, metadata, single-label, and private/special-use IP destinations matching server outbound policy', () => {
    for (const blocked of [
      'webcal://localhost/feed.ics',
      'webcal://printer.localhost/feed.ics',
      'webcal://printer.localdomain/feed.ics',
      'webcal://metadata.google.internal/computeMetadata/v1/',
      'webcal://instance-data.ec2.internal/latest',
      'webcal://intranet/feed.ics',
      'webcal://127.0.0.1/feed.ics',
      'webcal://127.1/feed.ics',
      'webcal://2130706433/feed.ics',
      'webcal://0x7f000001/feed.ics',
      'webcal://0.0.0.0/feed.ics',
      'webcal://10.0.0.5/feed.ics',
      'webcal://172.16.0.1/feed.ics',
      'webcal://192.168.1.10/feed.ics',
      'webcal://169.254.169.254/latest/meta-data/',
      'webcal://168.63.129.16/feed.ics',
      'webcal://100.64.0.1/feed.ics',
      'webcal://100.100.100.200/feed.ics',
      'webcal://192.0.2.1/feed.ics',
      'webcal://198.51.100.1/feed.ics',
      'webcal://203.0.113.1/feed.ics',
      'webcal://224.0.0.1/feed.ics',
      'webcal://255.255.255.255/feed.ics',
      'webcal://[::1]/feed.ics',
      'webcal://[::]/feed.ics',
      'webcal://[fc00::1]/feed.ics',
      'webcal://[fd00:ec2::254]/feed.ics',
      'webcal://[fe80::1]/feed.ics',
      'webcal://[64:ff9b::7f00:1]/feed.ics',
      'webcal://[2001:db8::1]/feed.ics',
      'webcal://[2002::1]/feed.ics',
      'webcal://[::ffff:127.0.0.1]/feed.ics',
      'webcal://[::ffff:169.254.169.254]/feed.ics',
    ]) {
      expect(parseWebcal(blocked), blocked).toBeNull();
    }
  });

  it('enforces MAX_WEBCAL_URL_LENGTH', () => {
    const prefix = 'webcal://calendar.example.com/';
    const maxValid = prefix + 'a'.repeat(MAX_WEBCAL_URL_LENGTH - prefix.length);
    const tooLong = prefix + 'a'.repeat(MAX_WEBCAL_URL_LENGTH - prefix.length + 1);
    expect(parseWebcal(maxValid)).toBe(
      `https://calendar.example.com/${'a'.repeat(MAX_WEBCAL_URL_LENGTH - prefix.length)}`,
    );
    expect(parseWebcal(tooLong)).toBeNull();
  });
});

describe('webcal helpers', () => {
  it('builds the protocol handler template URL with literal %s', () => {
    expect(webcalHandlerTemplate('https://cal.example.test/')).toBe(
      `https://cal.example.test${WEBCAL_HANDLER_PATH}?url=%s`,
    );
  });

  it('extracts raw ?url= query parameter while preserving literal plus signs and malformed escapes', () => {
    expect(extractRawWebcalParam('?url=webcal://calendar.example.com/a+b.ics')).toBe(
      'webcal://calendar.example.com/a+b.ics',
    );
    expect(
      extractRawWebcalParam(
        '?foo=1&url=webcal%3A%2F%2Fcalendar.example.com%2Fa%2Bb.ics%3Ftz%3DUTC%252B2',
      ),
    ).toBe('webcal://calendar.example.com/a+b.ics?tz=UTC%2B2');
    expect(extractRawWebcalParam('?url')).toBe('');
    expect(extractRawWebcalParam('', 'webcal://fallback.example.com/feed.ics')).toBe(
      'webcal://fallback.example.com/feed.ics',
    );
    expect(safeDecodeURIComponent('100%20ok%ZZ')).toBe('100 ok%ZZ');
  });

  it('queues, peeks, and clears pending subscriptions by id', () => {
    const first = queueWebcalSubscription('https://calendar.example.com/one.ics');
    expect(peekPendingWebcalSubscription()).toEqual(first);
    // Peeking twice stays idempotent for StrictMode renders.
    expect(peekPendingWebcalSubscription()).toEqual(first);

    const second = queueWebcalSubscription('https://calendar.example.com/two.ics');
    // Clearing a stale id does not erase the newer queued subscription.
    clearPendingWebcalSubscription(first.id);
    expect(peekPendingWebcalSubscription()).toEqual(second);

    clearPendingWebcalSubscription(second.id);
    expect(peekPendingWebcalSubscription()).toBeNull();
  });
});
