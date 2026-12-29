import { describe, expect, it } from 'vitest';
import {
  composeSeedFromMailto,
  extractRawMailtoParam,
  MAILTO_HANDLER_PATH,
  mailtoBodyToHTML,
  mailtoHandlerTemplate,
  MAX_MAILTO_BODY_LENGTH,
  MAX_MAILTO_RECIPIENT_LENGTH,
  MAX_MAILTO_RECIPIENTS_PER_FIELD,
  MAX_MAILTO_SUBJECT_LENGTH,
  MAX_MAILTO_URL_LENGTH,
  parseMailto,
  safeDecodeURIComponent,
} from './mailto';

describe('parseMailto', () => {
  it('parses bare, single-recipient, multi-recipient, and case-insensitive mailto URIs', () => {
    expect(parseMailto('mailto:')).toEqual({
      to: [],
      cc: [],
      bcc: [],
      subject: '',
      body: '',
    });

    expect(parseMailto('MAILTO:alice@example.com')).toEqual({
      to: ['alice@example.com'],
      cc: [],
      bcc: [],
      subject: '',
      body: '',
    });

    expect(parseMailto('MailTo:alice@example.com,bob@example.org')).toEqual({
      to: ['alice@example.com', 'bob@example.org'],
      cc: [],
      bcc: [],
      subject: '',
      body: '',
    });
  });

  it('parses to, cc, bcc, subject, and body with RFC 6068 percent-decoding and literal plus signs', () => {
    const uri =
      'mailto:alice+news@example.com?to=carol+work@example.com&cc=dan@example.com,erin@example.org' +
      '&bcc=frank@example.test&subject=C%2B%2B%20and%20C++%20%E2%80%94%20caf%C3%A9' +
      '&body=Line%201%0D%0ALine%202%0A2+2=4';

    expect(parseMailto(uri)).toEqual({
      to: ['alice+news@example.com', 'carol+work@example.com'],
      cc: ['dan@example.com', 'erin@example.org'],
      bcc: ['frank@example.test'],
      subject: 'C++ and C++ — café',
      body: 'Line 1\nLine 2\n2+2=4',
    });
  });

  it('handles case-insensitive header names, multiple recipient hfields, display names, and deduplication', () => {
    const uri =
      'mailto:Alice%20Smith%20%3Calice@example.com%3E?To=ALICE@example.com,%22Doe,%20Jane%22%20%3Cjane@example.com%3E' +
      '&CC=cc1@example.com&cc=cc2@example.com&BCC=bcc1@example.com&SUBJECT=First&subject=Second&BODY=First%20body&body=Second%20body';

    expect(parseMailto(uri)).toEqual({
      to: ['Alice Smith <alice@example.com>', '"Doe, Jane" <jane@example.com>'],
      cc: ['cc1@example.com', 'cc2@example.com'],
      bcc: ['bcc1@example.com'],
      subject: 'First',
      body: 'First body',
    });
  });

  it('supports share-style mailto URIs with empty path recipients', () => {
    expect(
      parseMailto(
        'mailto:?subject=Check%20this%20out&body=https%3A%2F%2Fexample.com%2Fpost%3Fa%3D1%26b%3D2',
      ),
    ).toEqual({
      to: [],
      cc: [],
      bcc: [],
      subject: 'Check this out',
      body: 'https://example.com/post?a=1&b=2',
    });
  });

  it('rejects non-mailto schemes and empty input', () => {
    for (const invalid of [
      '',
      '   ',
      'javascript:alert(1)',
      'https://example.com',
      'http://example.com',
      'data:text/html,<script>alert(1)</script>',
      'file:///etc/passwd',
      'alice@example.com',
      '\r\nmailto:alice@example.com',
    ]) {
      expect(parseMailto(invalid)).toBeNull();
    }
  });

  it('drops unsafe and unknown header fields like attach, from, reply-to, in-reply-to, and x-*', () => {
    const uri =
      'mailto:alice@example.com' +
      '?from=spoofed@evil.example' +
      '&sender=spoofed@evil.example' +
      '&reply-to=attacker@evil.example' +
      '&attach=/etc/passwd' +
      '&attachment=file:///etc/shadow' +
      '&in-reply-to=%3Cfake@evil.example%3E' +
      '&references=%3Cfake@evil.example%3E' +
      '&content-type=text/html' +
      '&x-custom=evil' +
      '&subject=Safe%20subject' +
      '&body=Safe%20body';

    expect(parseMailto(uri)).toEqual({
      to: ['alice@example.com'],
      cc: [],
      bcc: [],
      subject: 'Safe subject',
      body: 'Safe body',
    });
  });

  it('prevents CRLF and control-character header injection in recipients, subject, and body', () => {
    const uri =
      'mailto:alice@example.com,injected@example.com%0d%0aBcc:evil@attacker.example' +
      '?to=ok@example.com,null%00@example.com,tab%09@example.com' +
      '&cc=bad%0aX-Header:1@example.com,good-cc@example.com' +
      '&bcc=Bcc:sneaky@evil.example,good-bcc@example.com' +
      '&subject=Hello%0d%0aBcc:%20evil@attacker.example%00%1b%7f' +
      '&body=Line%201%0d%0aLine%202%00%07%1b%09indented';

    expect(parseMailto(uri)).toEqual({
      to: ['alice@example.com', 'ok@example.com'],
      cc: ['good-cc@example.com'],
      bcc: ['good-bcc@example.com'],
      subject: 'Hello Bcc: evil@attacker.example',
      body: 'Line 1\nLine 2\tindented',
    });
  });

  it('strips Unicode bidirectional control characters from subjects and display names and rejects them in addresses', () => {
    const uri =
      'mailto:%E2%80%AEAlice%E2%80%AC%20%3Calice@example.com%3E,bad%E2%80%AE@example.com' +
      '?subject=Invoice%E2%80%AEfdp.exe%E2%81%A6%E2%80%8F';

    expect(parseMailto(uri)).toEqual({
      to: ['Alice <alice@example.com>'],
      cc: [],
      bcc: [],
      subject: 'Invoicefdp.exe',
      body: '',
    });
  });

  it('never double-decodes percent-encoded sequences', () => {
    expect(
      parseMailto('mailto:alice@example.com?subject=%250d%250a&body=100%25%20off%2520deal'),
    ).toEqual({
      to: ['alice@example.com'],
      cc: [],
      bcc: [],
      subject: '%0d%0a',
      body: '100% off%20deal',
    });
  });

  it('handles malformed percent-encoding gracefully without throwing', () => {
    expect(safeDecodeURIComponent('100% off%20today%ZZ')).toBe('100% off today%ZZ');
    expect(
      parseMailto('mailto:alice@example.com?subject=Save%20100%&body=Bad%E0%A4%Aseq%20ok'),
    ).toEqual({
      to: ['alice@example.com'],
      cc: [],
      bcc: [],
      subject: 'Save 100%',
      body: 'Bad%E0%A4%Aseq ok',
    });
  });

  it('drops invalid or malformed recipient addresses', () => {
    const uri =
      'mailto:not-an-address,javascript:alert(1),..bad@example.com,a@b@c.com,' +
      'alice@example.com/path,Bad:Header%20%3Cevil@example.com%3E,' +
      '%22Unclosed%20%3Cbad@example.com%3E,valid@example.com';

    expect(parseMailto(uri)).toEqual({
      to: ['valid@example.com'],
      cc: [],
      bcc: [],
      subject: '',
      body: '',
    });
  });

  it('enforces URL, recipient, subject, and body size limits', () => {
    const oversizedUrl = `mailto:alice@example.com?body=${'a'.repeat(MAX_MAILTO_URL_LENGTH)}`;
    expect(parseMailto(oversizedUrl)).toBeNull();

    const longSubject = 's'.repeat(MAX_MAILTO_SUBJECT_LENGTH + 50);
    const longBody = 'b'.repeat(MAX_MAILTO_BODY_LENGTH + 500);
    const manyRecipients = Array.from(
      { length: MAX_MAILTO_RECIPIENTS_PER_FIELD + 20 },
      (_, i) => `u${i}@example.com`,
    ).join(',');
    const longRecipient = `${'n'.repeat(MAX_MAILTO_RECIPIENT_LENGTH)} <x@example.com>`;

    const parsed = parseMailto(
      `mailto:${manyRecipients}?cc=${encodeURIComponent(longRecipient)},ok@example.com&subject=${longSubject}&body=${longBody}`,
    );
    expect(parsed).not.toBeNull();
    expect(parsed!.to).toHaveLength(MAX_MAILTO_RECIPIENTS_PER_FIELD);
    expect(parsed!.cc).toEqual(['ok@example.com']);
    expect(parsed!.subject).toHaveLength(MAX_MAILTO_SUBJECT_LENGTH);
    expect(parsed!.body).toHaveLength(MAX_MAILTO_BODY_LENGTH);
  });
});

describe('mailto helpers', () => {
  it('builds the protocol handler template URL with literal %s', () => {
    expect(mailtoHandlerTemplate('https://mail.example.test/')).toBe(
      `https://mail.example.test${MAILTO_HANDLER_PATH}?mailto=%s`,
    );
  });

  it('extracts raw ?mailto= query parameter while preserving literal plus signs', () => {
    expect(extractRawMailtoParam('?mailto=mailto:alice+tag@example.com')).toBe(
      'mailto:alice+tag@example.com',
    );
    expect(
      extractRawMailtoParam(
        '?foo=1&mailto=mailto%3Aalice%2Btag%40example.com%3Fsubject%3DC%252B%252B',
      ),
    ).toBe('mailto:alice+tag@example.com?subject=C%2B%2B');
    expect(extractRawMailtoParam('', 'mailto:fallback@example.com')).toBe(
      'mailto:fallback@example.com',
    );
  });

  it('escapes HTML in mailto body and builds a compose seed safely', () => {
    const body = '<img src=x onerror=alert(1)>\n\n-- \nNot a signature';
    expect(mailtoBodyToHTML(body)).toBe(
      '<p>&lt;img src=x onerror=alert(1)&gt;</p><p></p><p>-- </p><p>Not a signature</p>',
    );

    const parsed = parseMailto(
      'mailto:bob@example.com?cc=carol@example.com&bcc=dave@example.com&subject=Hi&body=Hello%0AWorld',
    )!;
    expect(composeSeedFromMailto(parsed)).toEqual({
      to: ['bob@example.com'],
      cc: ['carol@example.com'],
      bcc: ['dave@example.com'],
      subject: 'Hi',
      bodyHTML: '<p>Hello</p><p>World</p>',
      bodyText: 'Hello\nWorld',
    });
  });
});
