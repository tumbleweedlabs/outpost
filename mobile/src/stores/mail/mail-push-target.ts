/**
 * Pure push-reference Mail target parser for `stores.mail.warmNewMailPush` and
 * `stores.mail.warmFollowUpPush`.
 *
 * Mirrors the Mail subset of `navigation/link-router.ts`
 * (`resolvePushTargetFields`, `parseOutpostLink`, `parseWorkspacePathOnly`,
 * `parseItemLinkUri`) with zero React, React Native, TanStack Query, `sync/`,
 * or `navigation/` UI dependencies.
 */

const OUTPOST_LINK_SCHEMES = [
  'com.tumbleweedlabs.outpost',
  'com.tumbleweedlabs.outpost.dev',
] as const;

const KNOWN_NON_MAIL_PUSH_KINDS = new Set(['calendar_event', 'calendar', 'task']);

export interface MailPushTargetFields {
  readonly url?: string | null;
  readonly targetKind?: string | null;
  readonly target_kind?: string | null;
  readonly targetId?: string | null;
  readonly target_id?: string | null;
  readonly eventType?: string | null;
  readonly event_type?: string | null;
}

export interface ResolvedMailPushTarget {
  readonly kind: 'email-message' | 'email-thread';
  readonly id: string;
  readonly accountId?: string;
  readonly messageIdHeader?: string;
  readonly view?: 'follow_ups' | 'trash' | 'archive';
}

/**
 * Returns `true` when `reference` is a safe, non-empty opaque push reference
 * segment (`prf_...` or legacy resource ID) with no path/query/whitespace hazards.
 */
export function isValidMailPushReference(reference: string | null | undefined): boolean {
  if (typeof reference !== 'string') {
    return false;
  }
  const trimmed = reference.trim();
  return trimmed.length > 0 && !/[\s\r\n#?/]/.test(trimmed);
}

/**
 * Returns `true` when `id` is a valid Mail message/thread identifier with no
 * whitespace, newline, fragment, or query delimiters.
 */
export function isValidMailTargetId(id: string | null | undefined): id is string {
  return typeof id === 'string' && id.length > 0 && !/[\s\r\n#?]/.test(id);
}

/**
 * Returns `true` when `rawKind` explicitly names a non-Mail push target App
 * (`calendar_event`, `calendar`, `task`).
 */
export function isKnownNonMailPushKind(rawKind: string | null | undefined): boolean {
  if (typeof rawKind !== 'string') {
    return false;
  }
  return KNOWN_NON_MAIL_PUSH_KINDS.has(rawKind.trim().toLowerCase());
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

function normalizeMailView(
  raw: string | null | undefined,
): 'follow_ups' | 'trash' | 'archive' | undefined {
  const lower = raw?.trim().toLowerCase();
  if (lower === 'follow_ups' || lower === 'trash' || lower === 'archive') {
    return lower;
  }
  return undefined;
}

function parseMailWorkspacePath(rawPath: string): ResolvedMailPushTarget | null {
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
  if (head !== 'mail' && head !== 'email') {
    return null;
  }

  if (segments.length === 1) {
    const id = params.get('message')?.trim() || undefined;
    if (!isValidMailTargetId(id)) {
      return null;
    }
    const view = normalizeMailView(params.get('view'));
    const accountId = nonEmptyTrimmed(params.get('account_id'));
    if (id.startsWith('thr_')) {
      return {
        kind: 'email-thread',
        id,
        ...(accountId ? { accountId } : {}),
        ...(view ? { view } : {}),
      };
    }
    const messageIdHeader = nonEmptyTrimmed(params.get('mid'));
    return {
      kind: 'email-message',
      id,
      ...(messageIdHeader ? { messageIdHeader } : {}),
      ...(accountId ? { accountId } : {}),
      ...(view ? { view } : {}),
    };
  }

  if ((second === 'threads' || second === 'thread') && segments.length === 3) {
    const id = segments[2];
    if (!isValidMailTargetId(id)) {
      return null;
    }
    const accountId = nonEmptyTrimmed(params.get('account_id'));
    const view = normalizeMailView(params.get('view'));
    return {
      kind: 'email-thread',
      id,
      ...(accountId ? { accountId } : {}),
      ...(view ? { view } : {}),
    };
  }

  if ((second === 'messages' || second === 'message') && segments.length === 3) {
    const id = segments[2];
    if (!isValidMailTargetId(id)) {
      return null;
    }
    const messageIdHeader = nonEmptyTrimmed(params.get('mid'));
    const accountId = nonEmptyTrimmed(params.get('account_id'));
    const view = normalizeMailView(params.get('view'));
    return {
      kind: 'email-message',
      id,
      ...(messageIdHeader ? { messageIdHeader } : {}),
      ...(accountId ? { accountId } : {}),
      ...(view ? { view } : {}),
    };
  }

  return null;
}

function parseMailItemLinkUri(trimmed: string): ResolvedMailPushTarget | null {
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
  const decodedId = safeDecode(parts[1] ?? '');
  if (!decodedId || !isValidMailTargetId(decodedId)) {
    return null;
  }

  const params = parseQueryString(queryPart);
  const accountId = nonEmptyTrimmed(params.get('account_id'));

  if (
    kindToken === 'email' ||
    kindToken === 'email-message' ||
    kindToken === 'mail-message' ||
    kindToken === 'mail_message' ||
    kindToken === 'message'
  ) {
    const messageIdHeader = nonEmptyTrimmed(params.get('mid'));
    return {
      kind: 'email-message',
      id: decodedId,
      ...(messageIdHeader ? { messageIdHeader } : {}),
      ...(accountId ? { accountId } : {}),
    };
  }

  if (
    kindToken === 'thread' ||
    kindToken === 'email-thread' ||
    kindToken === 'mail-thread' ||
    kindToken === 'mail_thread'
  ) {
    return {
      kind: 'email-thread',
      id: decodedId,
      ...(accountId ? { accountId } : {}),
    };
  }

  return null;
}

/**
 * Parses a push notification `url` (`outpost-item://email/...`,
 * `outpost-item://thread/...`,
 * `com.tumbleweedlabs.outpost(.dev)://open?path=/mail/...`, `/mail?message=...`,
 * `/mail/messages/...`, or `/mail/threads/...`) into a Mail target, returning
 * `null` for non-Mail or malformed URLs.
 */
export function parseMailPushUrl(
  rawUrl: string | null | undefined,
): ResolvedMailPushTarget | null {
  if (typeof rawUrl !== 'string') {
    return null;
  }
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return null;
  }
  if (/^outpost-item:\/\//i.test(trimmed)) {
    return parseMailItemLinkUri(trimmed);
  }
  const unwrappedPath = unwrapOutpostOpenPath(trimmed);
  if (unwrappedPath !== null) {
    return parseMailWorkspacePath(unwrappedPath);
  }
  if (trimmed.startsWith('/')) {
    return parseMailWorkspacePath(trimmed);
  }
  return null;
}

/**
 * Resolves a Mail message or thread target from push notification detail fields
 * (`target_kind`, `target_id`, `event_type`, and/or `url`). Returns `null` when
 * the payload explicitly targets another App, represents an unresolved
 * `mfu_*` follow-up without a concrete message/thread ID, or carries no valid
 * Mail target.
 */
export function resolveMailPushTarget(
  fields: MailPushTargetFields,
): ResolvedMailPushTarget | null {
  const rawUrl = fields.url?.trim() || '';
  const rawKind = (fields.targetKind ?? fields.target_kind)?.trim().toLowerCase() || '';
  const rawTargetId = (fields.targetId ?? fields.target_id)?.trim() || '';
  const rawEventType = (fields.eventType ?? fields.event_type)?.trim().toLowerCase() || '';

  if (KNOWN_NON_MAIL_PUSH_KINDS.has(rawKind)) {
    return null;
  }

  const urlTarget = rawUrl ? parseMailPushUrl(rawUrl) : null;
  const urlParams = rawUrl ? extractWorkspacePathQueryParams(rawUrl) : new Map<string, string>();
  const urlViewParam = normalizeMailView(urlParams.get('view'));
  const isFollowUpView =
    rawEventType === 'mail_followup' ||
    rawKind === 'mail_followup' ||
    urlTarget?.view === 'follow_ups' ||
    urlViewParam === 'follow_ups';

  if (rawKind && isValidMailTargetId(rawTargetId)) {
    const accountId = urlTarget?.accountId ?? nonEmptyTrimmed(urlParams.get('account_id'));
    const messageIdHeader =
      urlTarget?.messageIdHeader ?? nonEmptyTrimmed(urlParams.get('mid'));
    const view = isFollowUpView ? 'follow_ups' : urlTarget?.view;

    switch (rawKind) {
      case 'mail_thread':
        return {
          kind: 'email-thread',
          id: rawTargetId,
          ...(accountId ? { accountId } : {}),
          ...(view ? { view } : {}),
        };
      case 'mail_message':
        return {
          kind: 'email-message',
          id: rawTargetId,
          ...(messageIdHeader ? { messageIdHeader } : {}),
          ...(accountId ? { accountId } : {}),
          ...(view ? { view } : {}),
        };
      case 'mail': {
        const isThread = urlTarget?.kind === 'email-thread' || rawTargetId.startsWith('thr_');
        if (isThread) {
          return {
            kind: 'email-thread',
            id: rawTargetId,
            ...(accountId ? { accountId } : {}),
            ...(view ? { view } : {}),
          };
        }
        return {
          kind: 'email-message',
          id: rawTargetId,
          ...(messageIdHeader ? { messageIdHeader } : {}),
          ...(accountId ? { accountId } : {}),
          ...(view ? { view } : {}),
        };
      }
      case 'mail_followup': {
        if (rawTargetId.startsWith('thr_')) {
          return {
            kind: 'email-thread',
            id: rawTargetId,
            ...(accountId ? { accountId } : {}),
            view: 'follow_ups',
          };
        }
        if (rawTargetId.startsWith('msg_')) {
          return {
            kind: 'email-message',
            id: rawTargetId,
            ...(messageIdHeader ? { messageIdHeader } : {}),
            ...(accountId ? { accountId } : {}),
            view: 'follow_ups',
          };
        }
        if (urlTarget) {
          return {
            ...urlTarget,
            view: 'follow_ups',
          };
        }
        // `mfu_*` follow-up ID without a concrete thread or message ID yet:
        // caller resolves `sent_message_id` / `thread_id` from `/mail/follow-ups`.
        return null;
      }
      default:
        break;
    }
  }

  if (!urlTarget) {
    return null;
  }

  if (isFollowUpView && urlTarget.view !== 'follow_ups') {
    return {
      ...urlTarget,
      view: 'follow_ups',
    };
  }
  return urlTarget;
}
