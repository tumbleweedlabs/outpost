import type { Middleware } from 'openapi-fetch';
import { LATEST_SEQ_HEADER, parseLatestSeq } from '../api/query-seq';
import { ETAG_LOOKUP_TIMEOUT_MS, type ETagEntry, type UserCacheStore } from './types';

const EXCLUDED_PATH_RE = /^\/api\/v1\/(?:auth|admin|meta|me|events|sync|jobs|shares)(?:\/|$)/;

export function isWeakETag(raw: string | null | undefined): string | null {
  const s = raw?.trim();
  return s &&
    s.startsWith('W/"') &&
    s.endsWith('"') &&
    s.length >= 4 &&
    !s.slice(3, -1).includes('"')
    ? s
    : null;
}

export function canonicalRequestKey(rawUrl: string): string {
  if (rawUrl.startsWith('/')) return rawUrl.split('#', 1)[0]!;
  try {
    const u = new URL(rawUrl);
    return u.pathname + u.search;
  } catch {
    return rawUrl;
  }
}

export function isEligibleConditionalPath(requestKey: string): boolean {
  const p = requestKey.split('?', 1)[0]!;
  return p.startsWith('/api/v1/') && p.length > 8 && !EXCLUDED_PATH_RE.test(p);
}

export interface ConditionalETagMiddlewareOptions {
  readonly getStore: () => UserCacheStore | null;
  /**
   * Returns the active signed-in User ID so `X-Outpost-Latest-Seq` headers can
   * be captured even before IndexedDB opens. Falls back to the active store's
   * `userID` when omitted.
   */
  readonly getActiveUserID?: () => string | null;
  /**
   * Reports whether this tab is allowed to persist weak ETags for `userID`.
   * Defaults to `() => true` when omitted so standalone unit tests do not
   * depend on ambient leader globals.
   */
  readonly isLeader?: (userID: string) => boolean;
  /** Records `X-Outpost-Latest-Seq` observed on GET responses before SSE opens. */
  readonly onObserveLatestSeq?: (userID: string, seq: bigint) => void;
  readonly lookupTimeoutMs?: number;
}

interface PendingConditional {
  readonly userID: string;
  readonly generation: number;
  readonly requestKey: string;
  readonly entry: ETagEntry;
}

function lookupETagBounded(
  store: UserCacheStore,
  requestKey: string,
  timeoutMs: number,
): Promise<ETagEntry | undefined> {
  const hot = store.peekETag(requestKey);
  if (hot) return Promise.resolve(hot);
  return new Promise<ETagEntry | undefined>((resolve) => {
    let settled = false;
    const settle = (val: ETagEntry | undefined) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(val);
    };
    const timer = setTimeout(() => settle(undefined), Math.max(0, timeoutMs));
    void store.getETag(requestKey).then(settle, () => settle(undefined));
  });
}

/**
 * Wires explicit weak `ETag` storage and `If-None-Match` -> `304 Not Modified`
 * short-circuiting into the Web API client without relying on browser HTTP disk
 * caching (server sends `Cache-Control: private, no-store`).
 */
export function createConditionalETagMiddleware(
  options: ConditionalETagMiddlewareOptions,
): Middleware {
  const inFlight = new Map<string, PendingConditional>();
  const lookupTimeoutMs = options.lookupTimeoutMs ?? ETAG_LOOKUP_TIMEOUT_MS;
  const isLeader = options.isLeader ?? (() => true);
  const activeStore = () => {
    const s = options.getStore();
    return s && !s.isDisabled() ? s : null;
  };

  return {
    async onRequest({ request, id, options: reqOpts }) {
      if (
        request.method !== 'GET' ||
        (reqOpts.parseAs && reqOpts.parseAs !== 'json') ||
        request.headers.has('If-None-Match')
      ) {
        return undefined;
      }
      const store = activeStore();
      if (!store) return undefined;
      const requestKey = canonicalRequestKey(request.url);
      if (!isEligibleConditionalPath(requestKey)) return undefined;

      const genBefore = store.getGeneration();
      const entry = await lookupETagBounded(store, requestKey, lookupTimeoutMs);
      if (!entry || store.isDisabled() || store.getGeneration() !== genBefore) return undefined;
      const weak = isWeakETag(entry.etag);
      if (!weak) return undefined;

      inFlight.set(id, { userID: store.userID, generation: genBefore, requestKey, entry });
      request.headers.set('If-None-Match', weak);
      return request;
    },

    async onResponse({ request, response, id, options: reqOpts }) {
      const pending = inFlight.get(id);
      inFlight.delete(id);
      if (request.method !== 'GET') return undefined;

      const store = activeStore();
      const seq = parseLatestSeq(response.headers.get(LATEST_SEQ_HEADER));
      if (seq !== undefined && options.onObserveLatestSeq) {
        const seqUserID = options.getActiveUserID
          ? options.getActiveUserID()
          : (store?.userID ?? null);
        if (seqUserID) options.onObserveLatestSeq(seqUserID, seq);
      }

      if (response.status === 304) {
        if (
          pending &&
          store &&
          store.userID === pending.userID &&
          store.getGeneration() === pending.generation
        ) {
          if (isLeader(store.userID)) {
            void store.touchETag(
              pending.requestKey,
              pending.entry.etag,
              { etag: isWeakETag(response.headers.get('ETag')) ?? pending.entry.etag, seq },
              pending.generation,
            );
          }
          const headers = new Headers(response.headers);
          headers.delete('Content-Length');
          headers.delete('Content-Encoding');
          if (!headers.has('Content-Type'))
            headers.set('Content-Type', pending.entry.contentType || 'application/json');
          return new Response(pending.entry.bodyText, { status: 200, statusText: 'OK', headers });
        }
        if (pending) {
          const headers = new Headers(request.headers);
          headers.delete('If-None-Match');
          // Detach `fetch` from `reqOpts` so native `window.fetch` never throws
          // `TypeError: Illegal invocation` due to `this === reqOpts`.
          const fetchFn = reqOpts.fetch;
          return fetchFn(new Request(request, { headers }));
        }
        return undefined;
      }

      if (
        response.status !== 200 ||
        !store ||
        !isLeader(store.userID) ||
        (reqOpts.parseAs && reqOpts.parseAs !== 'json')
      )
        return undefined;
      const requestKey = canonicalRequestKey(request.url);
      if (!isEligibleConditionalPath(requestKey)) return undefined;

      const weak = isWeakETag(response.headers.get('ETag'));
      if (!weak) return undefined;

      const gen = store.getGeneration();
      try {
        const bodyText = await response.clone().text();
        if (bodyText.length > 0 && !store.isDisabled() && store.getGeneration() === gen) {
          void store.putETag(
            {
              requestKey,
              etag: weak,
              bodyText,
              contentType: response.headers.get('Content-Type') ?? 'application/json',
              seq,
            },
            gen,
          );
        }
      } catch {
        /* keep caller response intact */
      }
      return undefined;
    },

    onError({ id }) {
      inFlight.delete(id);
      return undefined;
    },
  };
}
