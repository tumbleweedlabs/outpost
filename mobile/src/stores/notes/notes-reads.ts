import type { NoteDraft } from '@outpost/notes-editor-core/session';

import {
  DEFAULT_OFFLINE_NOTES_MAX_BYTES,
  OFFLINE_NOTE_PREVIEW_CHARS,
  type CachedNoteLinkRecord,
  type NoteFolderList,
  type NoteOfflineRecord,
  type NoteOfflineSummary,
  type OfflineNotesUsage,
  type ScratchpadDocument,
} from '../../notes';
import type { CacheStore } from '../../storage/cache-db';
import type { SqliteRow } from '../../storage/types';
import {
  normalizeOfflineNotesMaxBytes,
  normalizeWikilinkMatchKey,
  parseNoteTagsJson,
  readCachedLastNoteId,
  readCachedLastScope,
  readCachedNoteFolderTree,
  readCachedRecoveryDraft,
  readCachedScratchpad,
  readOfflineNoteRowTx,
  readOfflineNotesUsageTx,
} from './notes-sqlite';

export interface NotesRecoveryDraftOverlayLookup {
  readonly found: boolean;
  readonly draft: NoteDraft | null;
}

/**
 * Minimal dependency contract for instant frame-1 local Notes reads.
 * Satisfied directly by `StoreCoreBundle` as well as `{ cache }`.
 */
export interface NotesReadDeps {
  readonly cache: CacheStore;
  /** Maximum offline Markdown text storage cap reported by `readStorageUsage` (default 500 MiB). */
  readonly maxBytes?: number;
  /**
   * Optional session-scoped in-memory recovery draft fallback lookup (used when
   * a queued draft write/clear was skipped on transient disk-full/teardown).
   */
  readonly lookupInMemoryRecoveryDraft?: (noteId: string) => NotesRecoveryDraftOverlayLookup;
}

export interface ReadOfflineSummariesOptions {
  /** Maximum Markdown characters selected per row for list previews (default `600`). */
  readonly previewChars?: number;
}

interface RawOfflineSummaryRow extends SqliteRow {
  readonly note_id: string;
  readonly title: string;
  readonly name: string;
  readonly path: string;
  readonly rel_path: string;
  readonly parent_id: string | null;
  readonly note_folder_id: string | null;
  readonly pinned: number;
  readonly tags_json: string;
  readonly content_prefix: string;
  readonly content_bytes: number;
  readonly etag: string;
  readonly modified_at: string;
  readonly last_opened_ms: number;
}

interface RawLinkLookupRow extends SqliteRow {
  readonly note_id: string;
  readonly title: string;
  readonly name: string;
  readonly path: string;
  readonly rel_path: string;
  readonly parent_id: string | null;
  readonly in_note_folder: number;
}

function mapLinkLookupRow(row: RawLinkLookupRow): CachedNoteLinkRecord {
  return {
    noteId: row.note_id,
    title: row.title,
    name: row.name,
    path: row.path,
    relPath: row.rel_path,
    parentId: row.parent_id ?? null,
    inNoteFolder: Number(row.in_note_folder) === 1,
  };
}

/**
 * Lists every Note inside the Workspace Notes tree (`in_note_folder = 1`),
 * pinned first and then most recently modified (`pinned DESC, modified_ms DESC,
 * note_id ASC`), selecting only `substr(content, 1, previewChars)` (default 600
 * chars) so list views never load up to 500 MiB of Markdown into JS memory.
 */
export async function readOfflineSummariesFromStore(
  deps: NotesReadDeps,
  options?: ReadOfflineSummariesOptions,
): Promise<NoteOfflineSummary[]> {
  const rawPreviewChars = options?.previewChars;
  const previewChars =
    rawPreviewChars !== undefined && Number.isFinite(rawPreviewChars)
      ? Math.max(0, Math.floor(rawPreviewChars))
      : OFFLINE_NOTE_PREVIEW_CHARS;

  return deps.cache.withDatabase(async (db) => {
    const rows = await db.getAll<RawOfflineSummaryRow>(
      `SELECT note_id, title, name, path, rel_path, parent_id, note_folder_id, pinned,
              tags_json, substr(content, 1, ?) AS content_prefix, content_bytes, etag,
              modified_at, last_opened_ms
       FROM notes_offline_text
       WHERE in_note_folder = 1
       ORDER BY pinned DESC, modified_ms DESC, note_id ASC`,
      [previewChars],
    );
    return rows.map((row) => ({
      noteId: row.note_id,
      title: row.title,
      name: row.name,
      path: row.path,
      relPath: row.rel_path,
      parentId: row.parent_id ?? null,
      noteFolderId: row.note_folder_id ?? null,
      pinned: Number(row.pinned) === 1,
      tags: parseNoteTagsJson(row.tags_json),
      contentPrefix: row.content_prefix ?? '',
      contentBytes: Number(row.content_bytes),
      etag: row.etag,
      modifiedAt: row.modified_at,
      lastOpenedMs: Number(row.last_opened_ms ?? 0),
    }));
  });
}

/**
 * Reads one full Markdown Note record from `notes_offline_text`.
 */
export async function readNoteFromStore(
  deps: NotesReadDeps,
  noteId: string,
): Promise<NoteOfflineRecord | null> {
  const trimmed = noteId.trim();
  if (!trimmed) {
    return null;
  }
  return deps.cache.withDatabase((db) => readOfflineNoteRowTx(db, trimmed));
}

/**
 * Resolves a cached Note for in-app Item Link or `[[wikilink]]` routing without
 * loading Markdown bodies into JS memory:
 *
 * - `isWikilink === false`: exact `note_id` lookup.
 * - `isWikilink === true`: case-insensitive `title` / `name` / `rel_path`
 *   matching with `.md` and leading-slash normalization, ordered by
 *   `modified_ms DESC LIMIT 5` (preserving newest-match selection).
 */
export async function readNoteForLinkLookupFromStore(
  deps: NotesReadDeps,
  idOrWikilink: string,
  isWikilink: boolean,
): Promise<CachedNoteLinkRecord | null> {
  const clean = idOrWikilink.trim();
  if (!clean) {
    return null;
  }

  if (!isWikilink) {
    const byId = await deps.cache.withDatabase((db) =>
      db.getFirst<RawLinkLookupRow>(
        `SELECT note_id, title, name, path, rel_path, parent_id, in_note_folder
         FROM notes_offline_text
         WHERE note_id = ?
         LIMIT 1`,
        [clean],
      ),
    );
    return byId ? mapLinkLookupRow(byId) : null;
  }

  const bare = normalizeWikilinkMatchKey(clean);
  if (!bare) {
    return null;
  }
  const withMd = `${bare}.md`;
  const rows = await deps.cache.withDatabase((db) =>
    db.getAll<RawLinkLookupRow>(
      `SELECT note_id, title, name, path, rel_path, parent_id, in_note_folder
       FROM notes_offline_text
       WHERE LOWER(title) = ?
          OR LOWER(name) = ?
          OR LOWER(name) = ?
          OR LOWER(rel_path) = ?
          OR LOWER(rel_path) = ?
       ORDER BY modified_ms DESC
       LIMIT 5`,
      [bare, bare, withMd, bare, withMd],
    ),
  );
  return rows[0] ? mapLinkLookupRow(rows[0]) : null;
}

/**
 * Reads the cached Notes folder tree snapshot (`notes.folders_snapshot`),
 * supporting both `{ data, cachedAt }` envelopes and legacy bare values.
 */
export function readFolderTreeSnapshotFromStore(
  deps: NotesReadDeps,
): Promise<NoteFolderList | null> {
  return readCachedNoteFolderTree(deps.cache);
}

/**
 * Stateless read of the cached Scratchpad document (`notes.scratchpad.document`),
 * supporting both `{ data, cachedAt }` envelopes and legacy bare values while
 * validating `typeof doc.content === 'string'`.
 */
export function readScratchpadFromStore(
  deps: NotesReadDeps,
): Promise<ScratchpadDocument | null> {
  return readCachedScratchpad(deps.cache);
}

/**
 * Reads on-device offline Notes byte usage and Note count from `notes_offline_text`.
 */
export function readStorageUsageFromStore(deps: NotesReadDeps): Promise<OfflineNotesUsage> {
  const maxBytes = normalizeOfflineNotesMaxBytes(deps.maxBytes ?? DEFAULT_OFFLINE_NOTES_MAX_BYTES);
  return deps.cache.withDatabase((db) => readOfflineNotesUsageTx(db, maxBytes));
}

/**
 * Reads the remembered last Notes list scope (`notes.last_scope`), supporting
 * both `{ data, cachedAt }` envelopes and legacy bare string values.
 */
export function readLastScopeFromStore(deps: NotesReadDeps): Promise<string | null> {
  return readCachedLastScope(deps.cache);
}

/**
 * Reads the remembered last opened Note ID (`notes.last_note`), supporting both
 * `{ data, cachedAt }` envelopes and legacy bare string values.
 */
export function readLastNoteIdFromStore(deps: NotesReadDeps): Promise<string | null> {
  return readCachedLastNoteId(deps.cache);
}

/**
 * Reads the recovery draft for `noteId` (`notes.draft.<noteId>`), consulting
 * the optional session-scoped in-memory fallback overlay first and falling back
 * to `cache_values` (supporting both envelopes and legacy bare values).
 */
export async function readRecoveryDraftFromStore(
  deps: NotesReadDeps,
  noteId: string,
): Promise<NoteDraft | null> {
  const cleanId = noteId.trim();
  if (!cleanId) {
    return null;
  }
  if (deps.lookupInMemoryRecoveryDraft) {
    const overlay = deps.lookupInMemoryRecoveryDraft(cleanId);
    if (overlay.found) {
      return overlay.draft;
    }
  }
  return readCachedRecoveryDraft(deps.cache, cleanId);
}
