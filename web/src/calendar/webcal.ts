export const WEBCAL_HANDLER_PATH = '/calendar/subscribe';
export const WEBCAL_QUERY_PARAM = 'url';

// Matches the server and SubscribeForm iCalendar feed URL limit.
export const MAX_WEBCAL_URL_LENGTH = 4096;

// Control characters (C0, DEL, C1), Unicode line/paragraph separators, and
// bidirectional override controls that could smuggle headers or spoof hosts.
const UNSAFE_CONTROL_RE = /[\p{Cc}\u2028\u2029]/u;
const BIDI_CONTROL_RE = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/u;

// Matches internal/outbound/provider.go dnsName: at least two LDH labels.
const DNS_NAME_RE = /^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/u;
const IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/u;
const WEBCAL_SCHEME_RE = /^webcals?:\/\//iu;

export interface PendingWebcalSubscription {
  id: number;
  url: string;
}

let nextPendingWebcalID = 1;
let pendingWebcalSubscription: PendingWebcalSubscription | null = null;

/**
 * Queues a normalized subscription URL to pre-fill the Subscribe to a calendar
 * sheet once `SyncDAVSettings` mounts. Never auto-submits.
 */
export function queueWebcalSubscription(url: string): PendingWebcalSubscription {
  pendingWebcalSubscription = { id: nextPendingWebcalID++, url };
  return pendingWebcalSubscription;
}

/** Reads the queued subscription without clearing it (StrictMode-safe). */
export function peekPendingWebcalSubscription(): PendingWebcalSubscription | null {
  return pendingWebcalSubscription;
}

/** Clears the queued subscription if it still matches `id`. */
export function clearPendingWebcalSubscription(id: number): void {
  if (pendingWebcalSubscription?.id === id) {
    pendingWebcalSubscription = null;
  }
}

/**
 * Builds the same-origin template URL passed to
 * `navigator.registerProtocolHandler('webcal', ...)`.
 */
export function webcalHandlerTemplate(origin: string): string {
  return `${origin.replace(/\/+$/u, '')}${WEBCAL_HANDLER_PATH}?${WEBCAL_QUERY_PARAM}=%s`;
}

/**
 * Decodes percent-encoded UTF-8 sequences once without throwing on stray or
 * malformed `%` sequences, and without turning literal `+` into space.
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
 * Reads the raw `?url=` query parameter from `location.searchStr` without
 * letting `URLSearchParams` turn literal `+` characters into spaces.
 */
export function extractRawWebcalParam(searchStr: string, fallback?: string): string | undefined {
  const query = searchStr.startsWith('?') ? searchStr.slice(1) : searchStr;
  if (query) {
    for (const part of query.split('&')) {
      if (part === WEBCAL_QUERY_PARAM) return '';
      if (part.startsWith(`${WEBCAL_QUERY_PARAM}=`)) {
        const raw = part.slice(WEBCAL_QUERY_PARAM.length + 1);
        // Avoid decoding an absurdly oversized parameter; parseWebcal rejects it.
        if (raw.length > MAX_WEBCAL_URL_LENGTH * 3) return raw;
        return safeDecodeURIComponent(raw);
      }
    }
  }
  return fallback;
}

function isAllowedPublicIPv4(a: number, b: number, c: number, d: number): boolean {
  if (a > 255 || b > 255 || c > 255 || d > 255) return false;
  // Parity with internal/outbound/provider.go allowedIP(ip, false).
  if (a === 0) return false; // 0.0.0.0/8
  if (a === 10) return false; // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return false; // 100.64.0.0/10 (includes 100.100.100.200/32)
  if (a === 127) return false; // 127.0.0.0/8
  if (a === 168 && b === 63 && c === 129 && d === 16) return false; // Azure platform virtual IP
  if (a === 169 && b === 254) return false; // 169.254.0.0/16 link-local
  if (a === 172 && b >= 16 && b <= 31) return false; // 172.16.0.0/12
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return false; // 192.0.0.0/24, 192.0.2.0/24
  if (a === 192 && b === 31 && c === 196) return false; // 192.31.196.0/24
  if (a === 192 && b === 52 && c === 193) return false; // 192.52.193.0/24
  if (a === 192 && b === 88 && c === 99) return false; // 192.88.99.0/24
  if (a === 192 && b === 168) return false; // 192.168.0.0/16
  if (a === 192 && b === 175 && c === 48) return false; // 192.175.48.0/24
  if (a === 198 && (b === 18 || b === 19)) return false; // 198.18.0.0/15
  if (a === 198 && b === 51 && c === 100) return false; // 198.51.100.0/24
  if (a === 203 && b === 0 && c === 113) return false; // 203.0.113.0/24
  if (a >= 224) return false; // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved
  return true;
}

function parseIPv6Groups(address: string): number[] | null {
  if (!address || address.includes('%')) return null;
  const halves = address.split('::');
  if (halves.length > 2) return null;

  const parsePart = (part: string): number[] | null => {
    if (!part) return [];
    const groups: number[] = [];
    for (const token of part.split(':')) {
      if (!/^[0-9a-f]{1,4}$/u.test(token)) return null;
      groups.push(Number.parseInt(token, 16));
    }
    return groups;
  };

  const left = parsePart(halves[0] ?? '');
  if (!left) return null;
  if (halves.length === 1) {
    return left.length === 8 ? left : null;
  }
  const right = parsePart(halves[1] ?? '');
  if (!right) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...Array<number>(missing).fill(0), ...right];
}

function isAllowedPublicIPv6(bracketedHost: string): boolean {
  const inner = bracketedHost.slice(1, -1).toLowerCase();
  const groups = parseIPv6Groups(inner);
  if (!groups) return false;
  const [g0, g1, g2, g3, g4, g5, g6, g7] = groups as [
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
  ];

  // Unmap IPv4-mapped IPv6 (::ffff:0:0/96) just like netip.Addr.Unmap().
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) {
    return isAllowedPublicIPv4(g6 >> 8, g6 & 0xff, g7 >> 8, g7 & 0xff);
  }

  // Must be within global unicast 2000::/3 (blocks ::, ::1, fc00::/7, fe80::/10, 64:ff9b::/96, ff00::/8).
  if (g0 < 0x2000 || g0 > 0x3fff) return false;
  // Parity with internal/outbound/provider.go blockedPrefixes.
  if (g0 === 0x2001 && g1 < 0x0200) return false; // 2001::/23
  if (g0 === 0x2001 && g1 === 0x0db8) return false; // 2001:db8::/32
  if (g0 === 0x2002) return false; // 2002::/16
  if (g0 === 0x2620 && g1 === 0x004f && g2 === 0x8000) return false; // 2620:4f:8000::/48
  if (g0 === 0x3fff && g1 < 0x1000) return false; // 3fff::/20
  return true;
}

function isAllowedHost(hostname: string): boolean {
  if (!hostname) return false;
  if (hostname.startsWith('[') && hostname.endsWith(']')) {
    return isAllowedPublicIPv6(hostname);
  }
  const ipv4Match = IPV4_RE.exec(hostname);
  if (ipv4Match) {
    return isAllowedPublicIPv4(
      Number(ipv4Match[1]),
      Number(ipv4Match[2]),
      Number(ipv4Match[3]),
      Number(ipv4Match[4]),
    );
  }
  const host = hostname.endsWith('.') ? hostname.slice(0, -1) : hostname;
  if (host.length > 253 || !DNS_NAME_RE.test(host)) return false;
  if (
    host.endsWith('.localhost') ||
    host.endsWith('.localdomain') ||
    host === 'metadata.google.internal' ||
    host === 'instance-data.ec2.internal'
  ) {
    return false;
  }
  return true;
}

/**
 * Validates a `webcal://` or `webcals://` URI and normalizes it to an `https://`
 * iCalendar feed URL matching the server's `outbound.FeedURL` rules.
 *
 * Returns `null` for non-webcal schemes, control/bidi characters, embedded
 * credentials, fragments, malformed/private/local/metadata hosts, invalid ports,
 * or URLs exceeding `MAX_WEBCAL_URL_LENGTH`.
 */
export function parseWebcal(raw: string): string | null {
  if (typeof raw !== 'string') return null;
  if (UNSAFE_CONTROL_RE.test(raw) || BIDI_CONTROL_RE.test(raw)) return null;

  const trimmed = raw.replace(/^ +| +$/gu, '');
  if (trimmed.length === 0 || trimmed.length > MAX_WEBCAL_URL_LENGTH) return null;
  if (/\s/u.test(trimmed) || trimmed.includes('#')) return null;

  const schemeMatch = WEBCAL_SCHEME_RE.exec(trimmed);
  if (!schemeMatch) return null;

  const rest = trimmed.slice(schemeMatch[0].length);
  // Prevent WHATWG URL from turning leading slashes/backslashes into a host.
  if (!rest || /^[/\\]/u.test(rest)) return null;

  const authEnd = rest.search(/[/?]/u);
  const authority = authEnd === -1 ? rest : rest.slice(0, authEnd);
  if (!authority || authority.includes('@') || authority.includes('\\')) return null;

  let parsed: URL;
  try {
    parsed = new URL(`https://${rest}`);
  } catch {
    return null;
  }

  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.hash) {
    return null;
  }
  if (parsed.port === '0') return null;

  const rawHostname = parsed.hostname.toLowerCase();
  if (!isAllowedHost(rawHostname)) return null;

  if (!rawHostname.startsWith('[') && rawHostname.endsWith('.')) {
    parsed.hostname = rawHostname.slice(0, -1);
  }

  const normalized = parsed.href;
  if (normalized.length > MAX_WEBCAL_URL_LENGTH) return null;
  return normalized;
}
