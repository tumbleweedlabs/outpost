/**
 * Shared `cache:<offset>` device-local pagination cursor helpers.
 *
 * Local cache cursors are synthesized for offline/SQLite-backed pagination and
 * must never be sent to the live Outpost Instance API.
 */

export const LOCAL_CACHE_CURSOR_PREFIX = 'cache:';

const NON_NEGATIVE_INT_RE = /^\d+$/;

/**
 * Returns `true` when `cursor` carries the device-local `cache:` prefix so
 * callers never forward synthetic offline offsets to server endpoints.
 */
export function isLocalCacheCursor(cursor: string | null | undefined): cursor is string {
  return typeof cursor === 'string' && cursor.startsWith(LOCAL_CACHE_CURSOR_PREFIX);
}

/**
 * Encodes a non-negative integer row offset into a `cache:<offset>` cursor.
 * Negative, fractional, or non-finite values clamp cleanly to `0`.
 */
export function encodeLocalCacheCursor(offset: number): string {
  const normalized = Number.isFinite(offset) && offset > 0 ? Math.floor(offset) : 0;
  return `${LOCAL_CACHE_CURSOR_PREFIX}${normalized}`;
}

/**
 * Decodes a strict `cache:<non-negative-int>` cursor back to its numeric offset,
 * returning `null` for server cursors, empty values, or malformed strings.
 */
export function decodeLocalCacheCursor(cursor: string | null | undefined): number | null {
  if (!isLocalCacheCursor(cursor)) {
    return null;
  }
  const rawOffset = cursor.slice(LOCAL_CACHE_CURSOR_PREFIX.length);
  if (!NON_NEGATIVE_INT_RE.test(rawOffset)) {
    return null;
  }
  const parsed = Number.parseInt(rawOffset, 10);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    return null;
  }
  return parsed;
}

/**
 * Resolves the local SQLite pagination offset from either a `cache:<offset>`
 * cursor or a live server cursor encountered after transitioning offline.
 */
export function resolveLocalCacheOffset(
  cursor: string | null | undefined,
  loadedItemCount?: number,
): number {
  if (!cursor) {
    return 0;
  }
  if (isLocalCacheCursor(cursor)) {
    return decodeLocalCacheCursor(cursor) ?? 0;
  }
  if (loadedItemCount !== undefined && Number.isFinite(loadedItemCount) && loadedItemCount > 0) {
    return Math.floor(loadedItemCount);
  }
  return 0;
}
