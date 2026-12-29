import {
  DEFAULT_MAX_CACHE_BYTES,
  MAX_QUOTA_RATIO,
  type CacheApp,
  type EvictionTier,
  type StorageEstimateLike,
} from './types';

export { canonicalRequestKey, isEligibleConditionalPath, isWeakETag } from './etag-middleware';

export interface ResolveBudgetOptions {
  readonly defaultMaxBytes?: number;
  readonly quotaRatio?: number;
  readonly estimateStorage?: () => Promise<StorageEstimateLike>;
}

export async function resolveCacheBudgetBytes(options: ResolveBudgetOptions = {}): Promise<number> {
  const max = Math.max(0, Math.floor(options.defaultMaxBytes ?? DEFAULT_MAX_CACHE_BYTES));
  const est =
    options.estimateStorage ??
    (typeof navigator !== 'undefined' && navigator.storage?.estimate
      ? () => navigator.storage.estimate()
      : undefined);
  if (est) {
    try {
      const q = (await est())?.quota;
      if (typeof q === 'number' && Number.isFinite(q) && q >= 0) {
        return Math.min(max, Math.floor(q * (options.quotaRatio ?? MAX_QUOTA_RATIO)));
      }
    } catch {
      /* ignore */
    }
  }
  return max;
}

/**
 * Estimates structured-clone byte size accurately for strings, Blobs,
 * ArrayBuffers/TypedArrays, nested objects/arrays (including nested Blobs),
 * and cyclic references.
 */
export function estimateByteSize(value: unknown, seen?: Set<object>): number {
  if (value == null) return 4;
  const t = typeof value;
  if (t === 'string') return (value as string).length * 2;
  if (t !== 'object') return t === 'bigint' ? 16 : t === 'number' ? 8 : t === 'boolean' ? 4 : 0;
  if (typeof Blob !== 'undefined' && value instanceof Blob) return value.size + 32;
  if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) return value.byteLength + 16;
  if (value instanceof Date) return 16;

  const visited = seen ?? new Set<object>();
  if (visited.has(value as object)) return 0;
  visited.add(value as object);

  if (Array.isArray(value)) {
    let n = 16;
    for (let i = 0; i < value.length; i += 1) n += estimateByteSize(value[i], visited);
    return n;
  }
  let n = 24;
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    n += k.length * 2 + estimateByteSize(v, visited);
  }
  return n;
}

const COLL_RE =
  /^(?:folders|tags|property-suggestions|search|batch|counts|columns|reminders|linked)$/;
const DETAIL_RE = /^(?:message|message-source|conversation|event|link|card|detail|linked|item)$/;
const ALLOW_SUB_RE =
  /^(?:folders|folder-roles|messages|conversations|conversation|message|message-source|message-html|views|vips|rules|accounts|follow-ups|calendars|occurrences|event|link|books|list|card|groups|columns|counts|tags|calendar|detail|paged|item|property-suggestions|note|body|scratchpad)$/;

const PATH_APP: Readonly<Record<string, CacheApp>> = {
  mail: 'mail',
  calendar: 'calendar',
  calendars: 'calendar',
  contacts: 'contacts',
  'address-books': 'contacts',
  drive: 'drive',
  notes: 'notes',
  tasks: 'tasks',
};
const ROOT_APP: Readonly<Record<string, CacheApp>> = {
  ...PATH_APP,
  'mail-signatures': 'mail',
  'calendar-birthdays': 'calendar',
};

const apiSegs = (key: string) => {
  const p = key.split('?', 1)[0]!;
  return p.startsWith('/api/v1/') ? p.slice(8).split('/') : null;
};

export function classifyRequestPath(requestKey: string): { app: CacheApp; tier: EvictionTier } {
  const [s1, s2, s3, s4] = apiSegs(requestKey) ?? [];
  const app = (s1 && PATH_APP[s1]) || 'shared';
  if (app === 'shared') return { app, tier: 'core_metadata' };

  const tier: EvictionTier =
    app === 'mail' && s2 === 'messages' && s3 && s4 === 'html'
      ? 'mail_html'
      : app === 'drive' && s2 === 'items' && s3 && (s4 === 'thumbnail' || s4 === 'preview')
        ? 'drive_thumbnail'
        : app === 'notes' && (s2 === 'scratchpad' || (Boolean(s2) && !s3 && !COLL_RE.test(s2!)))
          ? 'note_body'
          : (app === 'mail' && (s2 === 'messages' || s2 === 'conversations') && Boolean(s3)) ||
              (app === 'drive' && s2 === 'items' && Boolean(s3)) ||
              (app === 'calendar' && s2 === 'events' && Boolean(s3) && !s4) ||
              (s1 === 'contacts' && Boolean(s2) && !s3) ||
              (app === 'tasks' && Boolean(s2) && !s3 && !COLL_RE.test(s2!))
            ? 'detail'
            : 'core_metadata';
  return { app, tier };
}

export function classifyQuerySnapshot(
  queryKey: readonly unknown[],
  userID: string,
  data?: unknown,
): { app: CacheApp; tier: EvictionTier } | null {
  const [root, k1, k2, k3] = queryKey;
  if (!userID || queryKey.length < 2 || typeof root !== 'string') return null;

  if (root === 'drive' && k1 === 'thumbnail') {
    return k2 === userID &&
      (data === undefined || (typeof Blob !== 'undefined' && data instanceof Blob))
      ? { app: 'drive', tier: 'drive_thumbnail' }
      : null;
  }
  if (
    (root === 'settings' && k1 === 'preferences' && k2 === userID) ||
    ((root === 'capabilities' || root === 'tags') && k1 === userID)
  ) {
    return { app: 'shared', tier: 'core_metadata' };
  }
  const app = k1 === userID ? ROOT_APP[root] : undefined;
  if (!app) return null;

  if (app === 'drive' && (k2 === null || typeof k3 === 'boolean'))
    return { app, tier: 'core_metadata' };
  if (root === 'mail-signatures' || root === 'calendar-birthdays')
    return { app, tier: 'core_metadata' };

  const sub = typeof k2 === 'string' ? k2 : '';
  if (!ALLOW_SUB_RE.test(sub) || (app === 'tasks' && sub === 'paged' && k3 === 'trash'))
    return null;

  const tier: EvictionTier =
    app === 'mail' && sub === 'message-html'
      ? 'mail_html'
      : app === 'notes' && (sub === 'note' || sub === 'body' || sub === 'scratchpad')
        ? 'note_body'
        : DETAIL_RE.test(sub)
          ? 'detail'
          : 'core_metadata';
  return { app, tier };
}

export function isQuotaExceededError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const e = error as { name?: unknown; code?: unknown; message?: unknown };
  return (
    e.name === 'QuotaExceededError' ||
    e.name === 'NS_ERROR_DOM_QUOTA_REACHED' ||
    e.code === 22 ||
    e.code === 1014 ||
    (typeof e.message === 'string' && /quota/i.test(e.message))
  );
}

export function isDataCloneError(error: unknown): boolean {
  return Boolean(
    error && typeof error === 'object' && (error as { name?: unknown }).name === 'DataCloneError',
  );
}

export function isInvalidStateError(error: unknown): boolean {
  return Boolean(
    error &&
    typeof error === 'object' &&
    (error as { name?: unknown }).name === 'InvalidStateError',
  );
}
