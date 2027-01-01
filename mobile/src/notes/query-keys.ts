import { RECENT_NOTES_SCOPE } from './scopes';
import type { NotesListRequest } from './types';

/**
 * TanStack Query keys rooted under `['notes']` so `mobile/src/sync/invalidation.ts`
 * refreshes automatically via delta sync (`/api/v1/sync/changes`) and foreground
 * SSE (`item.changed`).
 *
 * Kept free of React, React Native, Expo, TanStack Query, `screens/`,
 * `components/`, `sync/`, and `scratchpad-session` imports so read-through
 * stores, prefetch adapters, replay rules, and Node tests share one canonical
 * key & constant module.
 */
export const NOTES_QUERY_KEYS = {
  root: ['notes'] as const,
  folders: ['notes', 'folders'] as const,
  tags: ['notes', 'tags'] as const,
  offline: ['notes', 'offline-summaries'] as const,
  list: (request: NotesListRequest) =>
    [
      'notes',
      'list',
      request.scopeId,
      request.scopeId === RECENT_NOTES_SCOPE ? 'modified' : request.sort,
      request.scopeId === RECENT_NOTES_SCOPE ? [] : [...request.tags].sort(),
      request.scopeId === RECENT_NOTES_SCOPE ? Boolean(request.serverRecent) : false,
    ] as const,
  trash: (notesPath: string) => ['notes', 'deleted', notesPath] as const,
  /** Shared with the rest of the app (`['me','preferences']`). */
  preferences: ['me', 'preferences'] as const,
} as const;

/** `cache_values` key for the cached Notes folder tree snapshot. */
export const NOTES_FOLDERS_SNAPSHOT_KEY = 'notes.folders_snapshot';
/** Per-device memory of the last Notes list scope (kept in `cache.db` `cache_values`). */
export const NOTES_LAST_SCOPE_KEY = 'notes.last_scope';
/** Per-device memory of the last opened Note ID (kept in `cache.db` `cache_values`). */
export const NOTES_LAST_NOTE_KEY = 'notes.last_note';
/** Canonical `cache_values` key for the last server-confirmed Scratchpad copy. */
export const SCRATCHPAD_OFFLINE_CACHE_KEY = 'notes.scratchpad.document';

/** Recovery drafts kept in `cache.db` so an unsaved live draft survives an app restart. */
export function noteRecoveryDraftKey(noteId: string): string {
  return `notes.draft.${noteId}`;
}

/** Default bounded ceiling for offline Markdown note text storage (500 MiB, ADR-0036). */
export const DEFAULT_OFFLINE_NOTES_MAX_BYTES = 500 * 1024 * 1024;
/** Server maximum `item_ids` per `POST /api/v1/notes/batch` request (`MaxNoteBatchItems`). */
export const DEFAULT_NOTES_BATCH_SIZE = 100;
/** Default bounded concurrency when falling back to single-note `GET /api/v1/notes/{id}`. */
export const DEFAULT_NOTES_FALLBACK_CONCURRENCY = 4;
/** Characters of note text kept per row for the list preview line. */
export const OFFLINE_NOTE_PREVIEW_CHARS = 600;
/** Most folders the App Drawer loads; deeper trees stop here rather than stall the drawer. */
export const NOTE_FOLDER_TREE_LIMIT = 2000;
/**
 * Bounded BFS concurrency for nested Notes subfolders so recursive folder
 * discovery never saturates Android OkHttp's per-host dispatcher limit (5) or
 * starves active note/list fetches.
 */
export const NOTE_FOLDER_LISTING_CONCURRENCY = 2;
/** Default page size for `GET /api/v1/notes` list queries. */
export const NOTES_PAGE_LIMIT = 100;
