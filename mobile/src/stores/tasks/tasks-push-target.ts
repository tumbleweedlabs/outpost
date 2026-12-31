/**
 * Pure push-reference Task target parser for `stores.tasks.warmReminderPush`.
 *
 * Mirrors the Task subset of `navigation/link-router.ts` (`resolvePushTargetFields`,
 * `parseOutpostLink`, `parseWorkspacePathOnly`, `parseItemLinkUri`) with zero
 * React, React Native, TanStack Query, or `navigation/` UI dependencies.
 */

const OUTPOST_LINK_SCHEMES = [
  'com.tumbleweedlabs.outpost',
  'com.tumbleweedlabs.outpost.dev',
] as const;

const KNOWN_NON_TASK_PUSH_KINDS = new Set([
  'mail_thread',
  'mail_message',
  'mail',
  'mail_followup',
  'calendar_event',
  'calendar',
]);

export interface TaskPushTargetFields {
  readonly url?: string | null;
  readonly targetKind?: string | null;
  readonly target_kind?: string | null;
  readonly targetId?: string | null;
  readonly target_id?: string | null;
  readonly eventType?: string | null;
  readonly event_type?: string | null;
}

export interface ResolvedTaskPushTarget {
  readonly kind: 'task';
  readonly id: string;
}

/**
 * Returns `true` when `reference` is a safe, non-empty opaque push reference
 * segment (`prf_...` or legacy resource ID) with no path/query/whitespace hazards.
 */
export function isValidPushReference(reference: string | null | undefined): boolean {
  if (typeof reference !== 'string') {
    return false;
  }
  const trimmed = reference.trim();
  return trimmed.length > 0 && !/[\s\r\n#?/]/.test(trimmed);
}

/**
 * Returns `true` when `id` is a valid Task identifier or `T-` ref with no
 * whitespace, newline, fragment, or query delimiters.
 */
export function isValidTaskTargetId(id: string | null | undefined): id is string {
  return typeof id === 'string' && id.length > 0 && !/[\s\r\n#?]/.test(id);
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

function parseTaskWorkspacePath(rawPath: string): ResolvedTaskPushTarget | null {
  const trimmed = rawPath.trim();
  if (!trimmed.startsWith('/') || trimmed.includes('#') || /[\r\n]/.test(trimmed)) {
    return null;
  }
  const queryIndex = trimmed.indexOf('?');
  const pathOnly = queryIndex >= 0 ? trimmed.slice(0, queryIndex) : trimmed;
  const rawSegments = pathOnly.split('/').filter(Boolean);
  const segments: string[] = [];
  for (const seg of rawSegments) {
    const decoded = safeDecode(seg);
    if (decoded === null || !decoded) {
      return null;
    }
    segments.push(decoded);
  }
  if (segments.length < 2) {
    return null;
  }
  const head = segments[0]?.toLowerCase();
  const second = segments[1]?.toLowerCase();
  if (head !== 'tasks') {
    return null;
  }
  const id =
    segments.length === 2
      ? segments[1]
      : segments.length === 3 && second === 'task'
        ? segments[2]
        : undefined;
  if (!isValidTaskTargetId(id)) {
    return null;
  }
  return { kind: 'task', id };
}

function parseTaskItemLinkUri(trimmed: string): ResolvedTaskPushTarget | null {
  const afterScheme = trimmed.slice('outpost-item://'.length);
  if (!afterScheme || afterScheme.includes('#') || /[\r\n]/.test(afterScheme)) {
    return null;
  }
  const queryIndex = afterScheme.indexOf('?');
  const pathPart = queryIndex >= 0 ? afterScheme.slice(0, queryIndex) : afterScheme;
  const parts = pathPart.split('/');
  if (parts.length !== 2) {
    return null;
  }
  if (parts[0]?.toLowerCase() !== 'task') {
    return null;
  }
  const decodedId = safeDecode(parts[1] ?? '');
  if (!decodedId || !isValidTaskTargetId(decodedId)) {
    return null;
  }
  return { kind: 'task', id: decodedId };
}

/**
 * Parses a push notification `url` (`outpost-item://task/...`,
 * `com.tumbleweedlabs.outpost(.dev)://open?path=/tasks/...`, or `/tasks/...`)
 * into a Task target, returning `null` for non-task or malformed URLs.
 */
export function parseTaskPushUrl(rawUrl: string | null | undefined): ResolvedTaskPushTarget | null {
  if (typeof rawUrl !== 'string') {
    return null;
  }
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return null;
  }
  if (/^outpost-item:\/\//i.test(trimmed)) {
    return parseTaskItemLinkUri(trimmed);
  }
  const unwrappedPath = unwrapOutpostOpenPath(trimmed);
  if (unwrappedPath !== null) {
    return parseTaskWorkspacePath(unwrappedPath);
  }
  if (trimmed.startsWith('/')) {
    return parseTaskWorkspacePath(trimmed);
  }
  return null;
}

/**
 * Resolves a Task target from push notification detail fields (`target_kind`,
 * `target_id`, and/or `url`). Returns `null` when the payload explicitly targets
 * another App or carries no valid Task target.
 */
export function resolveTaskPushTarget(fields: TaskPushTargetFields): ResolvedTaskPushTarget | null {
  const rawKind = (fields.targetKind ?? fields.target_kind)?.trim().toLowerCase() || '';
  const rawTargetId = (fields.targetId ?? fields.target_id)?.trim() || '';

  if (rawKind && isValidTaskTargetId(rawTargetId)) {
    if (rawKind === 'task') {
      return { kind: 'task', id: rawTargetId };
    }
    if (KNOWN_NON_TASK_PUSH_KINDS.has(rawKind)) {
      return null;
    }
  }

  return parseTaskPushUrl(fields.url);
}
