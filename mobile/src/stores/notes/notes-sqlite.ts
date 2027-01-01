import type { components } from '@outpost/api-client';
import type { NoteDraft } from '@outpost/notes-editor-core/session';

import {
  DEFAULT_OFFLINE_NOTES_MAX_BYTES,
  NOTES_FOLDERS_SNAPSHOT_KEY,
  NOTES_LAST_NOTE_KEY,
  NOTES_LAST_SCOPE_KEY,
  SCRATCHPAD_OFFLINE_CACHE_KEY,
  extractNoteTagsFromMarkdown,
  noteRecoveryDraftKey,
  type NoteFolderList,
  type NoteHeadingRecord,
  type NoteOfflineRecord,
  type OfflineNotesUsage,
  type ScratchpadDocument,
} from '../../notes';
import type { CacheStore } from '../../storage/cache-db';
import type { SqliteQueryExecutor, SqliteRow, SqliteTransaction } from '../../storage/types';
import {
  deleteCacheValueTx,
  readCacheValueEnvelope,
  readCacheValueEnvelopeTx,
  writeCacheValueEnvelopeTx,
  type ReadCacheValueEnvelopeOptions,
} from '../core/cache-values';
import type { StoreCoreBundle } from '../core/index';
import type { StoreWriteOutcome } from '../core/types';
import type { StoreWriteQueueOperationOptions } from '../core/write-queue';

export const NOTES_DEFAULT_WRITE_LANE = 'notes:items';
export const NOTES_FOLDERS_WRITE_LANE = 'notes:folders';
export const NOTES_SCRATCHPAD_WRITE_LANE = 'notes:scratchpad';
export const NOTES_LAST_SCOPE_WRITE_LANE = 'notes:pref:last_scope';
export const NOTES_LAST_NOTE_WRITE_LANE = 'notes:pref:last_note';

export function noteRecoveryDraftLane(noteId: string): string {
  return `notes:draft:${noteId.trim()}`;
}

export interface NoteOfflineUpsertInput {
  readonly noteId: string;
  readonly title: string;
  readonly name: string;
  readonly path: string;
  readonly relPath?: string | null;
  readonly parentId?: string | null;
  readonly noteFolderId?: string | null;
  readonly inNoteFolder?: boolean;
  readonly pinned?: boolean;
  readonly tags?: readonly string[];
  readonly headings?: readonly NoteHeadingRecord[];
  readonly content: string;
  readonly contentBytes?: number;
  readonly etag?: string | null;
  readonly modifiedAt?: string | null;
  /** Last time the user opened this Note on this device (`0` = never opened). */
  readonly lastOpenedMs?: number;
}

export interface BuildNoteOfflineUpsertFromDocumentOptions {
  /** Explicit Note ID override (defaults to `doc.id.trim()`). */
  readonly noteId?: string;
  /** Existing cached row used to preserve local fields (`pinned`, `headings`, `lastOpenedMs`, and folder fields while `inNoteFolder` stays true). */
  readonly existing?: Pick<
    NoteOfflineRecord,
    | 'relPath'
    | 'parentId'
    | 'noteFolderId'
    | 'inNoteFolder'
    | 'pinned'
    | 'headings'
    | 'etag'
    | 'modifiedAt'
    | 'lastOpenedMs'
  > | null;
  readonly pinned?: boolean;
  readonly tags?: readonly string[];
  readonly headings?: readonly NoteHeadingRecord[];
  readonly openedAtMs?: number;
  readonly fallbackModifiedAt?: string;
}

/**
 * Builds a `NoteOfflineUpsertInput` from a server `NoteDocument`, clearing
 * `relPath`, `parentId`, and `noteFolderId` instead of retaining stale folder
 * metadata whenever `in_note_folder === false`.
 */
export function buildNoteOfflineUpsertFromDocument(
  doc: components['schemas']['NoteDocument'],
  options?: BuildNoteOfflineUpsertFromDocumentOptions,
): NoteOfflineUpsertInput {
  const existing = options?.existing ?? null;
  const noteId = (options?.noteId ?? doc.id).trim();
  const inNoteFolder =
    typeof doc.in_note_folder === 'boolean' ? doc.in_note_folder : (existing?.inNoteFolder ?? true);
  const openedAtMs =
    options?.openedAtMs !== undefined && Number.isFinite(options.openedAtMs)
      ? Math.max(0, Math.floor(options.openedAtMs))
      : 0;

  return {
    noteId,
    title: doc.title,
    name: doc.name,
    path: doc.path,
    relPath: inNoteFolder ? (doc.rel_path ?? existing?.relPath ?? '') : (doc.rel_path ?? ''),
    parentId:
      doc.parent_id !== undefined
        ? doc.parent_id || null
        : inNoteFolder
          ? (existing?.parentId ?? null)
          : null,
    noteFolderId:
      doc.note_folder_id !== undefined
        ? doc.note_folder_id || null
        : inNoteFolder
          ? (existing?.noteFolderId ?? null)
          : null,
    inNoteFolder,
    pinned: options?.pinned !== undefined ? options.pinned : (existing?.pinned ?? false),
    tags: options?.tags !== undefined ? options.tags : extractNoteTagsFromMarkdown(doc.content),
    headings: options?.headings !== undefined ? options.headings : (existing?.headings ?? []),
    content: doc.content,
    contentBytes: utf8NoteByteLength(doc.content),
    etag: doc.etag ?? existing?.etag ?? '',
    modifiedAt: doc.modified_at ?? existing?.modifiedAt ?? options?.fallbackModifiedAt ?? '',
    lastOpenedMs: Math.max(existing?.lastOpenedMs ?? 0, openedAtMs),
  };
}

export interface EvictOfflineNotesToBudgetResult {
  readonly evictedIds: string[];
  readonly remainingBytes: number;
}

export interface UpsertNotesOfflineTextTxOptions {
  /** Optional byte ceiling enforced inside the same transaction via ADR-0036 LRU order. */
  readonly maxBytes?: number;
  readonly now?: string;
}

export interface EvictOfflineNotesTxOptions {
  /** When `true` (default), removes matching `recent_opened_items` (`pillar = 'notes'`) first. */
  readonly clearRecents?: boolean;
}

export interface EvictOfflineNotesTxResult {
  readonly notesDeleted: number;
  readonly recentItemsRemoved: number;
}

export interface EvictOfflineNotesByFolderTxResult {
  readonly affectedNoteIds: string[];
  readonly notesDeleted: number;
  readonly recentItemsRemoved: number;
}

export interface ExistingNoteOfflineMetadata {
  readonly noteId: string;
  readonly pinned: boolean;
  readonly modifiedAt: string;
  readonly contentBytes: number;
  readonly etag: string;
  readonly lastOpenedMs: number;
  readonly inNoteFolder: boolean;
  readonly noteFolderId: string | null;
  readonly parentId: string | null;
}

interface RawNoteOfflineRow extends SqliteRow {
  readonly note_id: string;
  readonly title: string;
  readonly name: string;
  readonly path: string;
  readonly rel_path: string;
  readonly parent_id: string | null;
  readonly note_folder_id: string | null;
  readonly in_note_folder: number;
  readonly pinned: number;
  readonly tags_json: string;
  readonly headings_json: string;
  readonly content: string;
  readonly content_bytes: number;
  readonly etag: string;
  readonly modified_at: string;
  readonly last_opened_ms: number;
}

interface RawExistingNoteMetadataRow extends SqliteRow {
  readonly note_id: string;
  readonly pinned: number;
  readonly modified_at: string;
  readonly content_bytes: number;
  readonly etag: string;
  readonly last_opened_ms: number;
  readonly in_note_folder: number;
  readonly note_folder_id: string | null;
  readonly parent_id: string | null;
}

const utf8Encoder = new TextEncoder();

// -----------------------------------------------------------------------------
// Shared pure normalization helpers
// -----------------------------------------------------------------------------

function isPlainRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function normalizeOfflineNotesMaxBytes(raw: number | undefined): number {
  if (raw === undefined || !Number.isFinite(raw)) {
    return DEFAULT_OFFLINE_NOTES_MAX_BYTES;
  }
  return Math.max(0, Math.floor(raw));
}

export function utf8NoteByteLength(text: string): number {
  return utf8Encoder.encode(text).byteLength;
}

export function parseNoteTimestampMs(raw: string | null | undefined): number {
  if (!raw) {
    return 0;
  }
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : 0;
}

export function dedupeNoteIds(
  values: readonly (string | null | undefined)[] | null | undefined,
): string[] {
  if (!values || values.length === 0) {
    return [];
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of values) {
    if (typeof raw !== 'string') {
      continue;
    }
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) {
      continue;
    }
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

export function normalizeNoteTag(raw: string | null | undefined): string {
  if (typeof raw !== 'string') {
    return '';
  }
  return raw.trim().replace(/^#+/u, '').trim().toLowerCase();
}

export function normalizeNoteTags(
  tags: readonly (string | null | undefined)[] | null | undefined,
): string[] {
  if (!tags || tags.length === 0) {
    return [];
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of tags) {
    const norm = normalizeNoteTag(raw);
    if (!norm || seen.has(norm)) {
      continue;
    }
    seen.add(norm);
    out.push(norm);
  }
  return out;
}

/**
 * Normalizes a `[[wikilink]]` target key identically to in-app Item Link
 * routing (strips leading slashes, strips trailing `.md`, and lowercases).
 */
export function normalizeWikilinkMatchKey(raw: string): string {
  return raw.trim().replace(/^\/+/u, '').replace(/\.md$/iu, '').toLowerCase();
}

export function parseNoteTagsJson(raw: string | null | undefined): string[] {
  if (!raw) {
    return [];
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      return [];
    }
    return parsed.filter((entry): entry is string => typeof entry === 'string');
  } catch {
    return [];
  }
}

export function parseNoteHeadingsJson(raw: string | null | undefined): NoteHeadingRecord[] {
  if (!raw) {
    return [];
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      return [];
    }
    const out: NoteHeadingRecord[] = [];
    for (const item of parsed) {
      if (isPlainRecord(item) && typeof item.level === 'number' && typeof item.text === 'string') {
        out.push({ level: item.level, text: item.text });
      }
    }
    return out;
  } catch {
    return [];
  }
}

function mapRawNoteOfflineRow(row: RawNoteOfflineRow): NoteOfflineRecord {
  return {
    noteId: row.note_id,
    title: row.title,
    name: row.name,
    path: row.path,
    relPath: row.rel_path,
    parentId: row.parent_id ?? null,
    noteFolderId: row.note_folder_id ?? null,
    inNoteFolder: Number(row.in_note_folder) === 1,
    pinned: Number(row.pinned) === 1,
    tags: parseNoteTagsJson(row.tags_json),
    headings: parseNoteHeadingsJson(row.headings_json),
    content: row.content,
    contentBytes: Number(row.content_bytes),
    etag: row.etag,
    modifiedAt: row.modified_at,
    lastOpenedMs: Number(row.last_opened_ms ?? 0),
  };
}

// -----------------------------------------------------------------------------
// Backward-compatible `cache_values` validators & Tx readers/writers
// -----------------------------------------------------------------------------

export function isNoteFolderList(value: unknown): value is NoteFolderList {
  if (!isPlainRecord(value)) {
    return false;
  }
  if (value.items !== null && !Array.isArray(value.items)) {
    return false;
  }
  if (
    'note_counts' in value &&
    value.note_counts !== undefined &&
    value.note_counts !== null &&
    !Array.isArray(value.note_counts)
  ) {
    return false;
  }
  if (
    'pinned_count' in value &&
    value.pinned_count !== undefined &&
    typeof value.pinned_count !== 'number'
  ) {
    return false;
  }
  return true;
}

export function isScratchpadDocument(value: unknown): value is ScratchpadDocument {
  return isPlainRecord(value) && typeof value.content === 'string';
}

export function isNoteDraft(value: unknown): value is NoteDraft {
  if (!isPlainRecord(value)) {
    return false;
  }
  if (typeof value.content !== 'string' || typeof value.conflicted !== 'boolean') {
    return false;
  }
  return (
    isPlainRecord(value.base) &&
    typeof value.base.id === 'string' &&
    typeof value.base.content === 'string'
  );
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

const NOTE_FOLDER_LIST_READ_OPTIONS: ReadCacheValueEnvelopeOptions<NoteFolderList> = {
  validate: isNoteFolderList,
};

const SCRATCHPAD_DOCUMENT_READ_OPTIONS: ReadCacheValueEnvelopeOptions<ScratchpadDocument> = {
  validate: isScratchpadDocument,
};

const NOTE_DRAFT_READ_OPTIONS: ReadCacheValueEnvelopeOptions<NoteDraft> = {
  validate: isNoteDraft,
};

const NON_EMPTY_STRING_READ_OPTIONS: ReadCacheValueEnvelopeOptions<string> = {
  validate: isNonEmptyString,
};

export async function readCachedNoteFolderTreeTx(
  db: SqliteQueryExecutor,
): Promise<NoteFolderList | null> {
  const envelope = await readCacheValueEnvelopeTx(
    db,
    NOTES_FOLDERS_SNAPSHOT_KEY,
    NOTE_FOLDER_LIST_READ_OPTIONS,
  );
  return envelope ? envelope.value : null;
}

export async function readCachedNoteFolderTree(cache: CacheStore): Promise<NoteFolderList | null> {
  const envelope = await readCacheValueEnvelope(
    cache,
    NOTES_FOLDERS_SNAPSHOT_KEY,
    NOTE_FOLDER_LIST_READ_OPTIONS,
  );
  return envelope ? envelope.value : null;
}

export async function writeCachedNoteFolderTreeTx(
  tx: SqliteTransaction,
  folderTree: NoteFolderList,
  now?: string,
): Promise<void> {
  await writeCacheValueEnvelopeTx(tx, NOTES_FOLDERS_SNAPSHOT_KEY, folderTree, { now });
}

export async function readCachedScratchpadTx(
  db: SqliteQueryExecutor,
): Promise<ScratchpadDocument | null> {
  const envelope = await readCacheValueEnvelopeTx(
    db,
    SCRATCHPAD_OFFLINE_CACHE_KEY,
    SCRATCHPAD_DOCUMENT_READ_OPTIONS,
  );
  return envelope ? envelope.value : null;
}

export async function readCachedScratchpad(cache: CacheStore): Promise<ScratchpadDocument | null> {
  const envelope = await readCacheValueEnvelope(
    cache,
    SCRATCHPAD_OFFLINE_CACHE_KEY,
    SCRATCHPAD_DOCUMENT_READ_OPTIONS,
  );
  return envelope ? envelope.value : null;
}

export async function writeCachedScratchpadTx(
  tx: SqliteTransaction,
  doc: ScratchpadDocument,
  now?: string,
): Promise<void> {
  await writeCacheValueEnvelopeTx(tx, SCRATCHPAD_OFFLINE_CACHE_KEY, doc, { now });
}

export async function readCachedLastScope(cache: CacheStore): Promise<string | null> {
  const envelope = await readCacheValueEnvelope(
    cache,
    NOTES_LAST_SCOPE_KEY,
    NON_EMPTY_STRING_READ_OPTIONS,
  );
  return envelope ? envelope.value : null;
}

export async function writeCachedLastScopeTx(
  tx: SqliteTransaction,
  scopeId: string,
  now?: string,
): Promise<void> {
  await writeCacheValueEnvelopeTx(tx, NOTES_LAST_SCOPE_KEY, scopeId, { now });
}

export async function deleteCachedLastScopeTx(tx: SqliteTransaction): Promise<void> {
  await deleteCacheValueTx(tx, NOTES_LAST_SCOPE_KEY);
}

export async function readCachedLastNoteId(cache: CacheStore): Promise<string | null> {
  const envelope = await readCacheValueEnvelope(
    cache,
    NOTES_LAST_NOTE_KEY,
    NON_EMPTY_STRING_READ_OPTIONS,
  );
  return envelope ? envelope.value : null;
}

export async function writeCachedLastNoteIdTx(
  tx: SqliteTransaction,
  noteId: string,
  now?: string,
): Promise<void> {
  await writeCacheValueEnvelopeTx(tx, NOTES_LAST_NOTE_KEY, noteId, { now });
}

export async function deleteCachedLastNoteIdTx(tx: SqliteTransaction): Promise<void> {
  await deleteCacheValueTx(tx, NOTES_LAST_NOTE_KEY);
}

export async function readCachedRecoveryDraft(
  cache: CacheStore,
  noteId: string,
): Promise<NoteDraft | null> {
  const cleanId = noteId.trim();
  if (!cleanId) {
    return null;
  }
  const envelope = await readCacheValueEnvelope(
    cache,
    noteRecoveryDraftKey(cleanId),
    NOTE_DRAFT_READ_OPTIONS,
  );
  return envelope ? envelope.value : null;
}

export async function writeCachedRecoveryDraftTx(
  tx: SqliteTransaction,
  noteId: string,
  draft: NoteDraft,
  now?: string,
): Promise<void> {
  await writeCacheValueEnvelopeTx(tx, noteRecoveryDraftKey(noteId.trim()), draft, { now });
}

export async function deleteCachedRecoveryDraftTx(
  tx: SqliteTransaction,
  noteId: string,
): Promise<void> {
  await deleteCacheValueTx(tx, noteRecoveryDraftKey(noteId.trim()));
}

// -----------------------------------------------------------------------------
// Inline `notes_offline_text` SQLite transaction primitives (FTS5 lane safe)
// -----------------------------------------------------------------------------

/**
 * Enforces ADR-0036's bounded offline Markdown storage budget inside an active
 * SQLite transaction by evicting never-opened Notes oldest-modified first, then
 * least-recently-opened Notes (`ORDER BY last_opened_ms ASC, modified_ms ASC,
 * note_id DESC`).
 *
 * LRU eviction never touches `recent_opened_items` and never fences evicted IDs.
 */
export async function evictOfflineNotesToBudgetTx(
  tx: SqliteTransaction,
  maxBytes: number,
): Promise<EvictOfflineNotesToBudgetResult> {
  const cap = normalizeOfflineNotesMaxBytes(maxBytes);
  const totalRow = await tx.getFirst<{ readonly total: number }>(
    'SELECT COALESCE(SUM(content_bytes), 0) AS total FROM notes_offline_text',
  );
  let totalBytes = Number(totalRow?.total ?? 0);
  if (totalBytes <= cap) {
    return { evictedIds: [], remainingBytes: totalBytes };
  }

  const candidates = await tx.getAll<{
    readonly note_id: string;
    readonly content_bytes: number;
  }>(
    `SELECT note_id, content_bytes
     FROM notes_offline_text
     ORDER BY last_opened_ms ASC, modified_ms ASC, note_id DESC`,
  );

  const evictedIds: string[] = [];
  for (const candidate of candidates) {
    if (totalBytes <= cap) {
      break;
    }
    await tx.run('DELETE FROM notes_offline_text WHERE note_id = ?', [candidate.note_id]);
    totalBytes = Math.max(0, totalBytes - Number(candidate.content_bytes));
    evictedIds.push(candidate.note_id);
  }

  return { evictedIds, remainingBytes: totalBytes };
}

/**
 * Upserts one Note row directly into `notes_offline_text` (maintaining
 * `notes_search_fts` via SQLite triggers) and preserves the greater
 * `last_opened_ms` value via `MAX(...)`.
 */
export async function upsertNoteOfflineRowTx(
  tx: SqliteTransaction,
  item: NoteOfflineUpsertInput,
  indexedAt: string,
): Promise<boolean> {
  const noteId = item.noteId.trim();
  if (!noteId) {
    return false;
  }
  const tags = normalizeNoteTags(item.tags);
  const tagsText = tags.join('\n');
  const headings = (item.headings ?? []).map((h) => ({
    level: Number(h.level),
    text: String(h.text ?? ''),
  }));
  const content = item.content ?? '';
  const contentBytes =
    item.contentBytes !== undefined && Number.isFinite(item.contentBytes)
      ? Math.max(0, Math.floor(item.contentBytes))
      : utf8NoteByteLength(content);
  const modifiedAt = (item.modifiedAt ?? '').trim();
  const modifiedMs = parseNoteTimestampMs(modifiedAt);
  const lastOpenedMs =
    item.lastOpenedMs !== undefined && Number.isFinite(item.lastOpenedMs)
      ? Math.max(0, Math.floor(item.lastOpenedMs))
      : 0;

  await tx.run(
    `INSERT INTO notes_offline_text (
      note_id,
      title,
      name,
      path,
      rel_path,
      parent_id,
      note_folder_id,
      in_note_folder,
      pinned,
      tags_json,
      tags_text,
      headings_json,
      content,
      content_bytes,
      etag,
      modified_at,
      modified_ms,
      last_opened_ms,
      indexed_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(note_id) DO UPDATE SET
      title = excluded.title,
      name = excluded.name,
      path = excluded.path,
      rel_path = excluded.rel_path,
      parent_id = excluded.parent_id,
      note_folder_id = excluded.note_folder_id,
      in_note_folder = excluded.in_note_folder,
      pinned = excluded.pinned,
      tags_json = excluded.tags_json,
      tags_text = excluded.tags_text,
      headings_json = excluded.headings_json,
      content = excluded.content,
      content_bytes = excluded.content_bytes,
      etag = excluded.etag,
      modified_at = excluded.modified_at,
      modified_ms = excluded.modified_ms,
      last_opened_ms = MAX(notes_offline_text.last_opened_ms, excluded.last_opened_ms),
      indexed_at = excluded.indexed_at`,
    [
      noteId,
      (item.title ?? '').trim(),
      (item.name ?? '').trim(),
      (item.path ?? '').trim(),
      (item.relPath ?? '').trim(),
      item.parentId?.trim() || null,
      item.noteFolderId?.trim() || null,
      item.inNoteFolder === false ? 0 : 1,
      item.pinned ? 1 : 0,
      JSON.stringify(tags),
      tagsText,
      JSON.stringify(headings),
      content,
      contentBytes,
      (item.etag ?? '').trim(),
      modifiedAt,
      modifiedMs,
      lastOpenedMs,
      indexedAt,
    ],
  );
  return true;
}

/**
 * Upserts a batch of Notes directly on `tx` inside a `useFtsLane: true`
 * transaction, optionally enforcing `maxBytes` via `evictOfflineNotesToBudgetTx`
 * inside the same transaction.
 */
export async function upsertNotesOfflineTextTx(
  tx: SqliteTransaction,
  items: readonly NoteOfflineUpsertInput[],
  options?: UpsertNotesOfflineTextTxOptions,
): Promise<EvictOfflineNotesToBudgetResult> {
  const indexedAt = options?.now ?? new Date().toISOString();
  for (const item of items) {
    await upsertNoteOfflineRowTx(tx, item, indexedAt);
  }
  if (options?.maxBytes !== undefined) {
    return evictOfflineNotesToBudgetTx(tx, options.maxBytes);
  }
  const totalRow = await tx.getFirst<{ readonly total: number }>(
    'SELECT COALESCE(SUM(content_bytes), 0) AS total FROM notes_offline_text',
  );
  return { evictedIds: [], remainingBytes: Number(totalRow?.total ?? 0) };
}

/**
 * Monotonically advances `last_opened_ms` for one Note inside an active transaction.
 */
export async function touchNoteOpenedTx(
  tx: SqliteTransaction,
  noteId: string,
  openedAtMs: number = Date.now(),
): Promise<boolean> {
  const trimmed = noteId.trim();
  if (!trimmed) {
    return false;
  }
  const timestampMs = Number.isFinite(openedAtMs)
    ? Math.max(0, Math.floor(openedAtMs))
    : Date.now();
  const res = await tx.run(
    `UPDATE notes_offline_text
     SET last_opened_ms = MAX(last_opened_ms, ?)
     WHERE note_id = ?`,
    [timestampMs, trimmed],
  );
  return res.changes > 0;
}

/**
 * Updates `pinned` in place for one or more Notes inside an active transaction.
 */
export async function setNotesPinnedTx(
  tx: SqliteTransaction,
  noteIds: readonly string[],
  pinned: boolean,
): Promise<number> {
  const ids = dedupeNoteIds(noteIds);
  if (ids.length === 0) {
    return 0;
  }
  const res = await tx.run(
    `UPDATE notes_offline_text
     SET pinned = ?
     WHERE note_id IN (SELECT value FROM json_each(?))`,
    [pinned ? 1 : 0, JSON.stringify(ids)],
  );
  return res.changes;
}

/**
 * Atomically removes `recent_opened_items` (`pillar = 'notes'`, unless
 * `clearRecents === false`) strictly before deleting `notes_offline_text` rows.
 */
export async function evictNotesTx(
  tx: SqliteTransaction,
  noteIds: readonly string[],
  options?: EvictOfflineNotesTxOptions,
): Promise<EvictOfflineNotesTxResult> {
  const ids = dedupeNoteIds(noteIds);
  if (ids.length === 0) {
    return { notesDeleted: 0, recentItemsRemoved: 0 };
  }
  const idsJson = JSON.stringify(ids);
  let recentItemsRemoved = 0;
  if (options?.clearRecents !== false) {
    const recRes = await tx.run(
      `DELETE FROM recent_opened_items
       WHERE pillar = 'notes'
         AND item_id IN (SELECT value FROM json_each(?))`,
      [idsJson],
    );
    recentItemsRemoved = recRes.changes;
  }
  const noteRes = await tx.run(
    `DELETE FROM notes_offline_text
     WHERE note_id IN (SELECT value FROM json_each(?))`,
    [idsJson],
  );
  return {
    notesDeleted: noteRes.changes,
    recentItemsRemoved,
  };
}

/**
 * Discovers child Note IDs inside `noteFolderId`, removes matching
 * `recent_opened_items` (`pillar = 'notes'`) strictly before deleting from
 * `notes_offline_text`, and returns the discovered IDs so callers can fence them.
 */
export async function evictNotesByFolderTx(
  tx: SqliteTransaction,
  noteFolderId: string,
  options?: EvictOfflineNotesTxOptions,
): Promise<EvictOfflineNotesByFolderTxResult> {
  const cleanFolderId = noteFolderId.trim();
  if (!cleanFolderId) {
    return { affectedNoteIds: [], notesDeleted: 0, recentItemsRemoved: 0 };
  }
  const childRows = await tx.getAll<{ readonly note_id: string }>(
    'SELECT note_id FROM notes_offline_text WHERE note_folder_id = ?',
    [cleanFolderId],
  );
  const affectedNoteIds = dedupeNoteIds(childRows.map((row) => row.note_id));

  let recentItemsRemoved = 0;
  if (options?.clearRecents !== false) {
    const recRes = await tx.run(
      `DELETE FROM recent_opened_items
       WHERE pillar = 'notes'
         AND item_id IN (SELECT note_id FROM notes_offline_text WHERE note_folder_id = ?)`,
      [cleanFolderId],
    );
    recentItemsRemoved = recRes.changes;
  }
  const noteRes = await tx.run('DELETE FROM notes_offline_text WHERE note_folder_id = ?', [
    cleanFolderId,
  ]);
  return {
    affectedNoteIds,
    notesDeleted: noteRes.changes,
    recentItemsRemoved,
  };
}

export async function readOfflineNoteRowTx(
  db: SqliteQueryExecutor,
  noteId: string,
): Promise<NoteOfflineRecord | null> {
  const trimmed = noteId.trim();
  if (!trimmed) {
    return null;
  }
  const row = await db.getFirst<RawNoteOfflineRow>(
    `SELECT note_id, title, name, path, rel_path, parent_id, note_folder_id,
            in_note_folder, pinned, tags_json, headings_json, content,
            content_bytes, etag, modified_at, last_opened_ms
     FROM notes_offline_text
     WHERE note_id = ?`,
    [trimmed],
  );
  return row ? mapRawNoteOfflineRow(row) : null;
}

export async function readExistingNoteMetadataByIdsTx(
  db: SqliteQueryExecutor,
  noteIds: readonly string[],
): Promise<Map<string, ExistingNoteOfflineMetadata>> {
  const ids = dedupeNoteIds(noteIds);
  const result = new Map<string, ExistingNoteOfflineMetadata>();
  if (ids.length === 0) {
    return result;
  }
  const rows = await db.getAll<RawExistingNoteMetadataRow>(
    `SELECT note_id, pinned, modified_at, content_bytes, etag, last_opened_ms,
            in_note_folder, note_folder_id, parent_id
     FROM notes_offline_text
     WHERE note_id IN (SELECT value FROM json_each(?))`,
    [JSON.stringify(ids)],
  );
  for (const row of rows) {
    result.set(row.note_id, {
      noteId: row.note_id,
      pinned: Number(row.pinned) === 1,
      modifiedAt: row.modified_at,
      contentBytes: Number(row.content_bytes),
      etag: row.etag,
      lastOpenedMs: Number(row.last_opened_ms ?? 0),
      inNoteFolder: Number(row.in_note_folder) === 1,
      noteFolderId: row.note_folder_id ?? null,
      parentId: row.parent_id ?? null,
    });
  }
  return result;
}

export async function readOfflineNotesUsageTx(
  db: SqliteQueryExecutor,
  maxBytes: number = DEFAULT_OFFLINE_NOTES_MAX_BYTES,
): Promise<OfflineNotesUsage> {
  const row = await db.getFirst<{
    readonly total_bytes: number;
    readonly note_count: number;
  }>(
    `SELECT COALESCE(SUM(content_bytes), 0) AS total_bytes,
            COUNT(*) AS note_count
     FROM notes_offline_text`,
  );
  return {
    totalBytes: Number(row?.total_bytes ?? 0),
    noteCount: Number(row?.note_count ?? 0),
    maxBytes: normalizeOfflineNotesMaxBytes(maxBytes),
  };
}

/**
 * Executes a Notes SQLite transaction on the shared `StoreWriteQueue` with
 * `useFtsLane: true` so `notes_offline_text` / `notes_search_fts` writes
 * interoperate safely with legacy `serializeCacheFtsWrite` writers while
 * validating rebuild generation, teardown draining, and disk-full guards.
 */
export function runNotesFtsTransaction<T>(
  core: StoreCoreBundle,
  fn: (tx: SqliteTransaction) => Promise<T>,
  options?: Omit<StoreWriteQueueOperationOptions, 'useFtsLane'>,
): Promise<StoreWriteOutcome<T>> {
  return core.queue.runTransaction(fn, {
    ...options,
    laneKey: options?.laneKey ?? NOTES_DEFAULT_WRITE_LANE,
    useFtsLane: true,
  });
}
