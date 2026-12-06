import { isValidRecipient } from './compose/recipient-field';
import type { ComposeSeed } from './compose/store';

export const MAILTO_HANDLER_PATH = '/mail/compose';
export const MAILTO_QUERY_PARAM = 'mailto';

// Conservative caps so an adversarial or oversized mailto: URI cannot freeze
// the composer or inflate draft payloads.
export const MAX_MAILTO_URL_LENGTH = 65_536;
export const MAX_MAILTO_RECIPIENTS_PER_FIELD = 100;
export const MAX_MAILTO_RECIPIENT_LENGTH = 320;
export const MAX_MAILTO_SUBJECT_LENGTH = 998;
export const MAX_MAILTO_BODY_LENGTH = 32_768;

// Control characters (C0, DEL, C1) plus Unicode line/paragraph separators that
// could smuggle header breaks or non-printable control bytes.
const UNSAFE_CONTROL_RE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u;
const BIDI_CONTROL_TEST_RE = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/u;
const BIDI_CONTROL_RE = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu;
const BODY_UNSAFE_CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/gu;
const SUBJECT_BREAK_RE = /[\r\n\t\u2028\u2029]+/gu;
const SUBJECT_UNSAFE_CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/gu;

export interface ParsedMailto {
  to: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  body: string;
}

/**
 * Builds the same-origin template URL passed to
 * `navigator.registerProtocolHandler('mailto', ...)`.
 */
export function mailtoHandlerTemplate(origin: string): string {
  return `${origin.replace(/\/+$/u, '')}${MAILTO_HANDLER_PATH}?${MAILTO_QUERY_PARAM}=%s`;
}

/**
 * Decodes percent-encoded UTF-8 sequences once without throwing on stray or
 * malformed `%` sequences, and without turning literal `+` into space (RFC 6068
 * treats `+` as a literal character, e.g. `alice+tag@example.com`).
 */
export function safeDecodeURIComponent(input: string): string {
  if (!input.includes('%')) return input;
  try {
    return decodeURIComponent(input);
  } catch {
    return input.replace(/(?:%[0-9A-Fa-f]{2})+/gu, (seq) => {
      try {
        return decodeURIComponent(seq);
      } catch {
        return seq;
      }
    });
  }
}

/**
 * Reads the raw `?mailto=` query parameter from `location.searchStr` without
 * letting `URLSearchParams` turn literal `+` characters into spaces.
 */
export function extractRawMailtoParam(searchStr: string, fallback?: string): string | undefined {
  const query = searchStr.startsWith('?') ? searchStr.slice(1) : searchStr;
  if (query) {
    for (const part of query.split('&')) {
      if (part === MAILTO_QUERY_PARAM) return '';
      if (part.startsWith(`${MAILTO_QUERY_PARAM}=`)) {
        const raw = part.slice(MAILTO_QUERY_PARAM.length + 1);
        // Avoid decoding an absurdly oversized parameter; parseMailto rejects it.
        if (raw.length > MAX_MAILTO_URL_LENGTH * 3) return raw;
        return safeDecodeURIComponent(raw);
      }
    }
  }
  return fallback;
}

function sliceSafe(text: string, maxLength: number): string {
  if (text.length <= maxLength) return text;
  let cut = text.slice(0, maxLength);
  // Avoid splitting a UTF-16 surrogate pair at the boundary.
  if (cut.length > 0) {
    const last = cut.charCodeAt(cut.length - 1);
    if (last >= 0xd800 && last <= 0xdbff) {
      cut = cut.slice(0, -1);
    }
  }
  return cut;
}

function isValidAddrSpec(addr: string): boolean {
  if (!addr || addr.length > 254) return false;
  if (UNSAFE_CONTROL_RE.test(addr) || BIDI_CONTROL_TEST_RE.test(addr) || /\s/u.test(addr)) return false;
  const at = addr.indexOf('@');
  if (at <= 0 || at !== addr.lastIndexOf('@')) return false;
  const local = addr.slice(0, at);
  const domain = addr.slice(at + 1);
  if (local.length > 64 || domain.length === 0 || domain.length > 253) return false;
  if (/^\.|\.\.|\.$/u.test(local) || /^\.|\.\.|\.$/u.test(domain)) return false;
  if (/[<>",;:\\()[\]]/u.test(local) || /[<>",;:\\()[\]/#?@]/u.test(domain)) return false;
  return isValidRecipient(addr);
}

function splitOutsideAngles(text: string): string[] {
  const parts: string[] = [];
  let current = '';
  let angle = 0;
  for (const char of text) {
    if (char === '<') angle += 1;
    else if (char === '>') angle = Math.max(0, angle - 1);
    if (angle === 0 && char === ',') {
      parts.push(current);
      current = '';
      continue;
    }
    current += char;
  }
  parts.push(current);
  return parts;
}

/**
 * Splits a comma-separated recipient string outside quotes and angle brackets.
 * Deliberately does NOT split on CR or LF so header-injection attempts like
 * `alice@example.com\r\nBcc:evil@example.com` remain intact and get dropped.
 */
function splitMailtoAddresses(decoded: string): string[] {
  const parts: string[] = [];
  let current = '';
  let quoted = false;
  let angle = 0;
  for (const char of decoded) {
    if (char === '"') {
      quoted = !quoted;
    } else if (!quoted && char === '<') {
      angle += 1;
    } else if (!quoted && char === '>') {
      angle = Math.max(0, angle - 1);
    }
    if (!quoted && angle === 0 && char === ',') {
      parts.push(current);
      current = '';
      continue;
    }
    current += char;
  }
  if (quoted) {
    // An unclosed quote should not swallow subsequent valid recipients.
    parts.push(...splitOutsideAngles(current));
  } else {
    parts.push(current);
  }
  return parts;
}

/**
 * Validates one decoded recipient token, returning `{ entry, address }` or
 * `null` if it contains control characters, malformed syntax, or an invalid
 * email address.
 */
function sanitizeRecipient(rawToken: string): { entry: string; address: string } | null {
  // Trim only ASCII space so CR/LF/tabs are still caught by UNSAFE_CONTROL_RE.
  const candidate = rawToken.replace(/^ +| +$/gu, '');
  if (!candidate || candidate.length > MAX_MAILTO_RECIPIENT_LENGTH) return null;
  if (UNSAFE_CONTROL_RE.test(candidate)) return null;

  if (!candidate.includes('<') && !candidate.includes('>')) {
    return isValidAddrSpec(candidate) ? { entry: candidate, address: candidate } : null;
  }

  const angleMatch = /^([^<>]*)<([^<>]+)>$/u.exec(candidate);
  if (!angleMatch) return null;
  const rawName = (angleMatch[1] ?? '').replace(BIDI_CONTROL_RE, '').trim();
  const addr = (angleMatch[2] ?? '').trim();
  if (!isValidAddrSpec(addr)) return null;

  if (!rawName) return { entry: addr, address: addr };

  // Reject unbalanced quotes in display name.
  let quoteCount = 0;
  for (const ch of rawName) {
    if (ch === '"') quoteCount += 1;
  }
  if (quoteCount % 2 !== 0) return null;

  // Reject unquoted colons/semicolons (RFC 5322 group/header syntax).
  const isQuoted = rawName.startsWith('"') && rawName.endsWith('"') && rawName.length >= 2;
  if (!isQuoted && /[:;]/u.test(rawName)) return null;

  return { entry: `${rawName} <${addr}>`, address: addr };
}

function appendRecipients(rawList: string, target: string[], seen: Set<string>): void {
  if (!rawList || target.length >= MAX_MAILTO_RECIPIENTS_PER_FIELD) return;
  const decoded = safeDecodeURIComponent(rawList);
  for (const token of splitMailtoAddresses(decoded)) {
    if (target.length >= MAX_MAILTO_RECIPIENTS_PER_FIELD) break;
    const valid = sanitizeRecipient(token);
    if (!valid) continue;
    const key = valid.address.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    target.push(valid.entry);
  }
}

function sanitizeSubject(decoded: string): string {
  const cleaned = decoded
    .replace(SUBJECT_BREAK_RE, ' ')
    .replace(SUBJECT_UNSAFE_CONTROL_RE, '')
    .replace(BIDI_CONTROL_RE, '')
    .trim();
  return sliceSafe(cleaned, MAX_MAILTO_SUBJECT_LENGTH);
}

function sanitizeBody(decoded: string): string {
  const cleaned = decoded
    .replace(/\r\n?/gu, '\n')
    .replace(/[\u2028\u2029]/gu, '\n')
    .replace(BODY_UNSAFE_CONTROL_RE, '');
  return sliceSafe(cleaned, MAX_MAILTO_BODY_LENGTH);
}

/**
 * Parses an RFC 6068 `mailto:` URI into safe Compose fields.
 *
 * Returns `null` if the input is not a `mailto:` URI or exceeds
 * `MAX_MAILTO_URL_LENGTH`. Only `to`, `cc`, `bcc`, `subject`, and `body` are
 * accepted; all other headers (`from`, `attach`, `reply-to`, `in-reply-to`,
 * `x-*`, etc.) and unsafe/injected recipient values are dropped.
 */
export function parseMailto(raw: string): ParsedMailto | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.replace(/^[ \t]+|[ \t]+$/gu, '');
  if (trimmed.length === 0 || trimmed.length > MAX_MAILTO_URL_LENGTH) return null;
  if (!/^mailto:/iu.test(trimmed)) return null;

  const rest = trimmed.slice('mailto:'.length);
  const queryStart = rest.indexOf('?');
  const rawPathTo = queryStart === -1 ? rest : rest.slice(0, queryStart);
  const rawQuery = queryStart === -1 ? '' : rest.slice(queryStart + 1);

  const to: string[] = [];
  const cc: string[] = [];
  const bcc: string[] = [];
  const seenTo = new Set<string>();
  const seenCc = new Set<string>();
  const seenBcc = new Set<string>();
  let subject = '';
  let body = '';

  appendRecipients(rawPathTo, to, seenTo);

  if (rawQuery) {
    let hasSubject = false;
    let hasBody = false;
    for (const pair of rawQuery.split('&')) {
      if (!pair) continue;
      const eq = pair.indexOf('=');
      if (eq <= 0) continue;
      const key = safeDecodeURIComponent(pair.slice(0, eq)).trim().toLowerCase();
      const rawValue = pair.slice(eq + 1);
      switch (key) {
        case 'to':
          appendRecipients(rawValue, to, seenTo);
          break;
        case 'cc':
          appendRecipients(rawValue, cc, seenCc);
          break;
        case 'bcc':
          appendRecipients(rawValue, bcc, seenBcc);
          break;
        case 'subject':
          if (!hasSubject) {
            subject = sanitizeSubject(safeDecodeURIComponent(rawValue));
            hasSubject = true;
          }
          break;
        case 'body':
          if (!hasBody) {
            body = sanitizeBody(safeDecodeURIComponent(rawValue));
            hasBody = true;
          }
          break;
        default:
          // Drop unsafe and unknown fields (from, attach, reply-to, etc.).
          break;
      }
    }
  }

  return { to, cc, bcc, subject, body };
}

function escapeHTML(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

/**
 * Converts a plain-text `mailto:` body into escaped TipTap paragraphs without
 * interpreting HTML or turning `-- ` lines into a signature block.
 */
export function mailtoBodyToHTML(body: string): string {
  if (!body) return '';
  return body
    .split('\n')
    .map((line) => (line ? `<p>${escapeHTML(line)}</p>` : '<p></p>'))
    .join('');
}

/** Builds a ComposeSeed from a parsed `mailto:` URI for both HTML and plain-text accounts. */
export function composeSeedFromMailto(parsed: ParsedMailto): ComposeSeed {
  const seed: ComposeSeed = {};
  if (parsed.to.length > 0) seed.to = parsed.to;
  if (parsed.cc.length > 0) seed.cc = parsed.cc;
  if (parsed.bcc.length > 0) seed.bcc = parsed.bcc;
  if (parsed.subject) seed.subject = parsed.subject;
  if (parsed.body) {
    seed.bodyHTML = mailtoBodyToHTML(parsed.body);
    seed.bodyText = parsed.body;
  }
  return seed;
}
