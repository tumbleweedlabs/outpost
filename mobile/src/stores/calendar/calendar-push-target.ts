/**
 * Pure push-reference Calendar target parser for `stores.calendar.warmReminderPush`.
 *
 * Mirrors the Calendar subset of `navigation/link-router.ts` (`resolvePushTargetFields`,
 * `parseOutpostLink`, `parseWorkspacePathOnly`, `parseItemLinkUri`) with zero
 * React, React Native, TanStack Query, `sync/`, or `navigation/` UI dependencies.
 */

const OUTPOST_LINK_SCHEMES = [
  'com.tumbleweedlabs.outpost',
  'com.tumbleweedlabs.outpost.dev',
] as const;

const KNOWN_NON_CALENDAR_PUSH_KINDS = new Set([
  'mail_thread',
  'mail_message',
  'mail',
  'mail_followup',
  'task',
]);

export interface CalendarPushTargetFields {
  readonly url?: string | null;
  readonly targetKind?: string | null;
  readonly target_kind?: string | null;
  readonly targetId?: string | null;
  readonly target_id?: string | null;
  readonly occurrence?: string | null;
  readonly recurrenceId?: string | null;
  readonly recurrence_id?: string | null;
  readonly date?: string | null;
  readonly eventType?: string | null;
  readonly event_type?: string | null;
}

export interface ResolvedCalendarPushTarget {
  readonly kind: 'calendar-event';
  readonly id: string;
  readonly calendarId?: string;
  readonly uid?: string;
  readonly occurrence?: string;
  readonly date?: string;
}

/**
 * Returns `true` when `reference` is a safe, non-empty opaque push reference
 * segment (`prf_...` or legacy resource ID) with no path/query/whitespace hazards.
 */
export function isValidCalendarPushReference(reference: string | null | undefined): boolean {
  if (typeof reference !== 'string') {
    return false;
  }
  const trimmed = reference.trim();
  return trimmed.length > 0 && !/[\s\r\n#?/]/.test(trimmed);
}

/**
 * Returns `true` when `id` is a valid Calendar event identifier with no
 * whitespace, newline, fragment, or query delimiters.
 */
export function isValidCalendarEventTargetId(id: string | null | undefined): id is string {
  return typeof id === 'string' && id.length > 0 && !/[\s\r\n#?]/.test(id);
}

/**
 * Returns `true` when `rawKind` explicitly names a non-Calendar push target App
 * (`mail*`, `task`).
 */
export function isKnownNonCalendarPushKind(rawKind: string | null | undefined): boolean {
  if (typeof rawKind !== 'string') {
    return false;
  }
  return KNOWN_NON_CALENDAR_PUSH_KINDS.has(rawKind.trim().toLowerCase());
}

function safeDecode(raw: string): string | null {
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

function parseQueryString(query: string): Map<string, string> {
  const params = new Map<string, string>();
  if (!query) {
    return params;
  }
  for (const pair of query.split('&')) {
    if (!pair) {
      continue;
    }
    const eqIdx = pair.indexOf('=');
    const rawKey = eqIdx >= 0 ? pair.slice(0, eqIdx) : pair;
    const rawVal = eqIdx >= 0 ? pair.slice(eqIdx + 1) : '';
    const key = safeDecode(rawKey.replace(/\+/g, ' '));
    const val = safeDecode(rawVal.replace(/\+/g, ' '));
    if (key !== null && val !== null) {
      params.set(key, val);
    }
  }
  return params;
}

function normalizeInstanceOrigin(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || /[\s\r\n]/.test(trimmed)) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return null;
  }
  if (!parsed.hostname || parsed.username || parsed.password) {
    return null;
  }
  if ((parsed.pathname && parsed.pathname !== '/') || parsed.search || parsed.hash) {
    return null;
  }
  return parsed.origin;
}

function unwrapOutpostOpenPath(trimmed: string): string | null {
  const lower = trimmed.toLowerCase();
  for (const scheme of OUTPOST_LINK_SCHEMES) {
    const prefix = `${scheme}://`;
    if (!lower.startsWith(prefix)) {
      continue;
    }
    const rest = trimmed.slice(prefix.length);
    const queryIdx = rest.indexOf('?');
    const action = (queryIdx >= 0 ? rest.slice(0, queryIdx) : rest)
      .replace(/\/+$/, '')
      .toLowerCase();
    if (action !== 'open' || queryIdx < 0) {
      return null;
    }
    const params = parseQueryString(rest.slice(queryIdx + 1));
    const pathParam = params.get('path');
    if (!pathParam) {
      return null;
    }
    const rawInstance = params.get('instance');
    if (rawInstance !== undefined && rawInstance.trim().length > 0) {
      if (!normalizeInstanceOrigin(rawInstance)) {
        return null;
      }
    }
    return pathParam;
  }
  return null;
}

function extractWorkspacePathQueryParams(rawUrl: string): Map<string, string> {
  const trimmed = rawUrl.trim();
  const candidate = unwrapOutpostOpenPath(trimmed)?.trim() ?? trimmed;
  if (!candidate.startsWith('/') || candidate.includes('#') || /[\r\n]/.test(candidate)) {
    return new Map();
  }
  const queryIdx = candidate.indexOf('?');
  if (queryIdx < 0) {
    return new Map();
  }
  return parseQueryString(candidate.slice(queryIdx + 1));
}

function nonEmptyTrimmed(value: string | null | undefined): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function buildCalendarTarget(
  id: string,
  extras: {
    readonly calendarId?: string;
    readonly uid?: string;
    readonly occurrence?: string;
    readonly date?: string;
  },
): ResolvedCalendarPushTarget {
  return {
    kind: 'calendar-event',
    id,
    ...(extras.calendarId ? { calendarId: extras.calendarId } : {}),
    ...(extras.uid ? { uid: extras.uid } : {}),
    ...(extras.occurrence ? { occurrence: extras.occurrence } : {}),
    ...(extras.date ? { date: extras.date } : {}),
  };
}

function parseCalendarWorkspacePath(rawPath: string): ResolvedCalendarPushTarget | null {
  const trimmed = rawPath.trim();
  if (!trimmed.startsWith('/') || trimmed.includes('#') || /[\r\n]/.test(trimmed)) {
    return null;
  }
  const queryIndex = trimmed.indexOf('?');
  const pathOnly = queryIndex >= 0 ? trimmed.slice(0, queryIndex) : trimmed;
  const queryPart = queryIndex >= 0 ? trimmed.slice(queryIndex + 1) : '';
  const params = parseQueryString(queryPart);

  const rawSegments = pathOnly.split('/').filter(Boolean);
  const segments: string[] = [];
  for (const seg of rawSegments) {
    const decoded = safeDecode(seg);
    if (decoded === null || !decoded) {
      return null;
    }
    segments.push(decoded);
  }
  if (segments.length < 1) {
    return null;
  }

  const head = segments[0]?.toLowerCase();
  const second = segments[1]?.toLowerCase();
  if (head !== 'calendar') {
    return null;
  }

  const id =
    segments.length === 1
      ? params.get('event')?.trim() || undefined
      : segments.length === 3 && (second === 'events' || second === 'event')
        ? segments[2]
        : undefined;
  if (!isValidCalendarEventTargetId(id)) {
    return null;
  }

  const calendarId = nonEmptyTrimmed(params.get('calendar_id'));
  const uid = nonEmptyTrimmed(params.get('uid'));
  const occurrence =
    nonEmptyTrimmed(params.get('occurrence')) ??
    nonEmptyTrimmed(params.get('occ')) ??
    nonEmptyTrimmed(params.get('recurrence_id'));
  const date = nonEmptyTrimmed(params.get('date'));

  return buildCalendarTarget(id, { calendarId, uid, occurrence, date });
}

function parseCalendarItemLinkUri(trimmed: string): ResolvedCalendarPushTarget | null {
  const afterScheme = trimmed.slice('outpost-item://'.length);
  if (!afterScheme || afterScheme.includes('#') || /[\r\n]/.test(afterScheme)) {
    return null;
  }
  const queryIndex = afterScheme.indexOf('?');
  const pathPart = queryIndex >= 0 ? afterScheme.slice(0, queryIndex) : afterScheme;
  const queryPart = queryIndex >= 0 ? afterScheme.slice(queryIndex + 1) : '';
  const parts = pathPart.split('/');
  if (parts.length !== 2) {
    return null;
  }
  const kindToken = parts[0]?.toLowerCase();
  if (kindToken !== 'event' && kindToken !== 'calendar_event' && kindToken !== 'calendar-event') {
    return null;
  }
  const decodedId = safeDecode(parts[1] ?? '');
  if (!decodedId || !isValidCalendarEventTargetId(decodedId)) {
    return null;
  }

  const params = parseQueryString(queryPart);
  const calendarId = nonEmptyTrimmed(params.get('calendar_id'));
  const uid = nonEmptyTrimmed(params.get('uid'));
  const occurrence =
    nonEmptyTrimmed(params.get('occurrence')) ??
    nonEmptyTrimmed(params.get('occ')) ??
    nonEmptyTrimmed(params.get('recurrence_id'));
  const date = nonEmptyTrimmed(params.get('date'));

  return buildCalendarTarget(decodedId, { calendarId, uid, occurrence, date });
}

/**
 * Parses a push notification `url` (`outpost-item://event/...`,
 * `com.tumbleweedlabs.outpost(.dev)://open?path=/calendar/...`,
 * `/calendar?event=...`, or `/calendar/events/...`) into a Calendar event target,
 * returning `null` for non-calendar or malformed URLs.
 */
export function parseCalendarPushUrl(
  rawUrl: string | null | undefined,
): ResolvedCalendarPushTarget | null {
  if (typeof rawUrl !== 'string') {
    return null;
  }
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return null;
  }
  if (/^outpost-item:\/\//i.test(trimmed)) {
    return parseCalendarItemLinkUri(trimmed);
  }
  const unwrappedPath = unwrapOutpostOpenPath(trimmed);
  if (unwrappedPath !== null) {
    return parseCalendarWorkspacePath(unwrappedPath);
  }
  if (trimmed.startsWith('/')) {
    return parseCalendarWorkspacePath(trimmed);
  }
  return null;
}

/**
 * Resolves a Calendar event target from push notification detail fields
 * (`target_kind`, `target_id`, `occurrence`/`recurrence_id`, `date`, and/or `url`).
 * Returns `null` when the payload explicitly targets another App or carries no
 * valid Calendar event target.
 */
export function resolveCalendarPushTarget(
  fields: CalendarPushTargetFields,
): ResolvedCalendarPushTarget | null {
  const rawKind = (fields.targetKind ?? fields.target_kind)?.trim().toLowerCase() || '';
  const rawTargetId = (fields.targetId ?? fields.target_id)?.trim() || '';
  const rawOccurrence =
    nonEmptyTrimmed(fields.occurrence) ??
    nonEmptyTrimmed(fields.recurrenceId) ??
    nonEmptyTrimmed(fields.recurrence_id);
  const rawDate = nonEmptyTrimmed(fields.date);

  if (KNOWN_NON_CALENDAR_PUSH_KINDS.has(rawKind)) {
    return null;
  }

  const rawUrl = fields.url?.trim() || '';
  const urlTarget = rawUrl ? parseCalendarPushUrl(rawUrl) : null;
  const urlParams = rawUrl ? extractWorkspacePathQueryParams(rawUrl) : new Map<string, string>();

  if (
    (rawKind === 'calendar_event' || rawKind === 'calendar') &&
    isValidCalendarEventTargetId(rawTargetId)
  ) {
    const calendarId = urlTarget?.calendarId ?? nonEmptyTrimmed(urlParams.get('calendar_id'));
    const uid = urlTarget?.uid ?? nonEmptyTrimmed(urlParams.get('uid'));
    const occurrence =
      rawOccurrence ??
      urlTarget?.occurrence ??
      nonEmptyTrimmed(urlParams.get('occurrence')) ??
      nonEmptyTrimmed(urlParams.get('occ')) ??
      nonEmptyTrimmed(urlParams.get('recurrence_id'));
    const date = rawDate ?? urlTarget?.date ?? nonEmptyTrimmed(urlParams.get('date'));
    return buildCalendarTarget(rawTargetId, { calendarId, uid, occurrence, date });
  }

  if (!urlTarget) {
    return null;
  }

  const occurrence = rawOccurrence ?? urlTarget.occurrence;
  const date = rawDate ?? urlTarget.date;
  if (occurrence !== urlTarget.occurrence || date !== urlTarget.date) {
    return buildCalendarTarget(urlTarget.id, {
      calendarId: urlTarget.calendarId,
      uid: urlTarget.uid,
      occurrence,
      date,
    });
  }
  return urlTarget;
}
