export type MeetingProvider = 'zoom' | 'google-meet' | 'teams' | 'webex' | 'jitsi';

export type TextSegment =
  | { kind: 'text'; text: string }
  | { kind: 'link'; text: string; href: string };

export interface EventLinkSources {
  conference_url?: string;
  url?: string;
  location?: string;
  description?: string;
}

export interface MeetingLink {
  href: string;
  source: 'conference' | 'url' | 'location' | 'description';
  provider?: MeetingProvider;
}

const urlCandidatePattern = /https?:\/\/[^\s<>"'`]+/gi;
const forbiddenSchemePrefix =
  /(?:^|[^A-Za-z0-9+.-])(?:javascript|vbscript|data|file|blob|mailto|tel|ftp|about|chrome|edge):$/i;
const trailingPunctuation = /[.,;:!?'"’”»›。，；：！？]/;

const zoomPathPattern =
  /^\/(?:(?:j|s|w|my)\/[^/]+|wc\/(?:join\/[^/]+|[^/]+\/join)|meeting\/[^/]+)/i;
const googleMeetPathPattern =
  /^\/(?:[a-z]{3}-[a-z]{4}-[a-z]{3}(?:\/|$)|lookup\/[^/]+|_meet\/[^/]+)/i;
const teamsPathPattern = /^\/(?:l\/meetup-join\/[^/]+|meet\/[^/]+|dl\/launcher\/[^/]+)/i;
const webexPathPattern =
  /^\/(?:(?:meet|join|m)\/[^/]+|[^/]+\/(?:j|e)\.php|[^/]+\/onstage\/g\.php|wbxmjs\/joinservice\/[^/]+|webappng\/sites\/[^/]+\/meeting\/[^/]+)/i;
const jitsiRoomPathPattern = /^\/[^/]+/;
const jaasRoomPathPattern = /^\/[^/]+\/[^/]+/;

/** Returns a normalized http(s) URL, rejecting non-web schemes, control characters, and embedded credentials. */
export function safeHttpURL(raw?: string): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed || /(?=\p{ASCII})\p{Cc}|\s/u.test(trimmed)) return undefined;
  if (!/^https?:\/\/[^/\\]/i.test(trimmed)) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
    if (parsed.username || parsed.password) return undefined;
    if (!parsed.hostname || parsed.hostname === '.' || parsed.hostname === '..') return undefined;
    return parsed.href;
  } catch {
    return undefined;
  }
}

function countChar(value: string, target: string): number {
  let count = 0;
  for (let i = 0; i < value.length; i++) {
    if (value[i] === target) count++;
  }
  return count;
}

function trimTrailingDelimiters(raw: string): string {
  let candidate = raw;
  while (candidate.length > 0) {
    const last = candidate[candidate.length - 1]!;
    if (trailingPunctuation.test(last)) {
      candidate = candidate.slice(0, -1);
      continue;
    }
    if (last === ')' && countChar(candidate, '(') < countChar(candidate, ')')) {
      candidate = candidate.slice(0, -1);
      continue;
    }
    if (last === ']' && countChar(candidate, '[') < countChar(candidate, ']')) {
      candidate = candidate.slice(0, -1);
      continue;
    }
    if (last === '}' && countChar(candidate, '{') < countChar(candidate, '}')) {
      candidate = candidate.slice(0, -1);
      continue;
    }
    break;
  }
  return candidate;
}

function pushText(segments: TextSegment[], text: string) {
  if (!text) return;
  const previous = segments[segments.length - 1];
  if (previous?.kind === 'text') {
    previous.text += text;
  } else {
    segments.push({ kind: 'text', text });
  }
}

/** Splits free text into plain text and safe http(s) link segments while preserving the exact text. */
export function splitTextLinks(text: string): TextSegment[] {
  if (!text) return [];
  const segments: TextSegment[] = [];
  let cursor = 0;
  urlCandidatePattern.lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = urlCandidatePattern.exec(text)) !== null) {
    const index = match.index;
    if (index < cursor) continue;

    if (index > 0) {
      const prev = text[index - 1]!;
      if (/[A-Za-z0-9+.-]/.test(prev)) continue;
      if (prev === ':' && forbiddenSchemePrefix.test(text.slice(0, index))) continue;
    }

    const candidate = trimTrailingDelimiters(match[0]);
    const href = safeHttpURL(candidate);
    if (!href) continue;

    pushText(segments, text.slice(cursor, index));
    segments.push({ kind: 'link', text: candidate, href });
    cursor = index + candidate.length;
  }

  pushText(segments, text.slice(cursor));
  return segments;
}

function hostMatches(host: string, domain: string): boolean {
  return host === domain || host.endsWith('.' + domain);
}

/** Recognizes Zoom, Google Meet, Microsoft Teams, Webex, and Jitsi meeting URLs. */
export function meetingProvider(raw?: string): MeetingProvider | undefined {
  const href = safeHttpURL(raw);
  if (!href) return undefined;
  const parsed = new URL(href);
  const host = parsed.hostname.toLowerCase().replace(/\.$/, '');
  const path = parsed.pathname;

  if (
    (hostMatches(host, 'zoom.us') ||
      hostMatches(host, 'zoom.com') ||
      hostMatches(host, 'zoomgov.com')) &&
    zoomPathPattern.test(path)
  ) {
    return 'zoom';
  }
  if (
    (host === 'meet.google.com' && googleMeetPathPattern.test(path)) ||
    (host === 'g.co' && /^\/meet\/[^/]+/i.test(path))
  ) {
    return 'google-meet';
  }
  if (
    (host === 'teams.microsoft.com' ||
      host === 'teams.live.com' ||
      host === 'teams.cloud.microsoft' ||
      hostMatches(host, 'teams.microsoft.us')) &&
    teamsPathPattern.test(path)
  ) {
    return 'teams';
  }
  if (hostMatches(host, 'webex.com') && webexPathPattern.test(path)) {
    return 'webex';
  }
  if (
    (hostMatches(host, 'jit.si') && jitsiRoomPathPattern.test(path)) ||
    (host === '8x8.vc' && jaasRoomPathPattern.test(path))
  ) {
    return 'jitsi';
  }
  return undefined;
}

export function isMeetingURL(raw?: string): boolean {
  return meetingProvider(raw) !== undefined;
}

/** Returns the ASCII hostname (punycode for IDNs) of a safe http(s) URL. */
export function linkHost(raw?: string): string | undefined {
  const href = safeHttpURL(raw);
  if (!href) return undefined;
  return new URL(href).hostname.replace(/\.$/, '');
}

/**
 * Returns visible text for a link. For IDN hostnames that encode to punycode
 * (`xn--...`), returns the normalized ASCII URL to avoid homograph spoofing.
 */
export function displayLinkText(raw: string, safeHref: string): string {
  const host = new URL(safeHref).hostname;
  if (/(?:^|\.)xn--/i.test(host)) {
    return safeHref;
  }
  return raw;
}

/**
 * Finds the single primary meeting link for an event or invitation:
 * 1. Explicit conference_url (CONFERENCE / X-GOOGLE-CONFERENCE) — any valid http(s) URL
 * 2. Event URL — only if it is a recognized meeting provider
 * 3. First recognized meeting link in Location
 * 4. First recognized meeting link in Description
 */
export function findMeetingLink(sources: EventLinkSources): MeetingLink | undefined {
  const conferenceHref = safeHttpURL(sources.conference_url);
  if (conferenceHref) {
    return {
      href: conferenceHref,
      source: 'conference',
      provider: meetingProvider(conferenceHref),
    };
  }

  const urlHref = safeHttpURL(sources.url);
  if (urlHref) {
    const provider = meetingProvider(urlHref);
    if (provider) {
      return { href: urlHref, source: 'url', provider };
    }
  }

  for (const field of ['location', 'description'] as const) {
    const text = sources[field];
    if (!text) continue;
    for (const segment of splitTextLinks(text)) {
      if (segment.kind !== 'link') continue;
      const provider = meetingProvider(segment.href);
      if (provider) {
        return { href: segment.href, source: field, provider };
      }
    }
  }

  return undefined;
}
