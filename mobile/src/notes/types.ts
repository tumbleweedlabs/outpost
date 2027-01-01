import type { components } from '@outpost/api-client';

/**
 * Framework-free Notes API/domain resource types, offline store record shapes,
 * and request error / problem helpers.
 *
 * Kept free of React, React Native, Expo, TanStack Query, `screens/`,
 * `components/`, `sync/`, and `scratchpad-session` imports so read-through
 * stores, queue/replay rules, UI screens, and pure-Node tests share one
 * canonical Notes domain layer.
 */

export type NoteFolder = components['schemas']['NoteFolder'];
export type NoteFolderList = components['schemas']['NoteFolderList'];
export type ListedNote = components['schemas']['ListedNote'];
export type NoteTrashItem = components['schemas']['TrashItem'];
export type ScratchpadDocument = components['schemas']['ScratchpadDocument'];

export type NotesSort = 'modified' | 'name' | 'created';
export type NotesLayout = 'compact' | 'comfortable';

export interface NoteListItem {
  readonly id: string;
  readonly title: string;
  readonly name: string;
  readonly path: string;
  readonly relPath: string;
  readonly parentId: string | null;
  /** The Workspace Notes folder this note lives under. */
  readonly noteFolderId: string | null;
  readonly pinned: boolean;
  readonly modifiedAt: string;
  readonly preview: string;
  /** Tags known on this device (from the offline text store); empty when unknown. */
  readonly tags: readonly string[];
  readonly sizeBytes: number;
}

export interface NoteCounts {
  readonly total: number;
  readonly pinned: number;
  /** Notes directly inside each folder ID. */
  readonly byFolder: Readonly<Record<string, number>>;
}

export interface NotesTagCount {
  readonly tag: string;
  readonly count: number;
}

export interface NotesFolderTreeNode {
  readonly folder: NoteFolder;
  readonly depth: number;
  readonly children: readonly NotesFolderTreeNode[];
}

export interface NotesListRequest {
  readonly scopeId: string;
  readonly tags: readonly string[];
  readonly sort: NotesSort;
  /** Whether the connected server advertises ADR-0037 `notes_recent_view`. */
  readonly serverRecent?: boolean;
}

export interface NoteHeadingRecord {
  readonly level: number;
  readonly text: string;
}

/**
 * One Note in the offline text store, without its full Markdown body.
 *
 * The Notes list reads every Note at once, and the store holds up to 500 MiB of
 * text, so the list only takes a short prefix for the preview line. The full body
 * stays in SQLite until a Note is opened.
 */
export interface NoteOfflineSummary {
  readonly noteId: string;
  readonly title: string;
  readonly name: string;
  readonly path: string;
  readonly relPath: string;
  readonly parentId: string | null;
  readonly noteFolderId: string | null;
  readonly pinned: boolean;
  readonly tags: readonly string[];
  /** The first `OFFLINE_NOTE_PREVIEW_CHARS` characters of the Markdown body. */
  readonly contentPrefix: string;
  readonly contentBytes: number;
  readonly etag: string;
  readonly modifiedAt: string;
  readonly lastOpenedMs: number;
}

export interface NoteOfflineRecord {
  readonly noteId: string;
  readonly title: string;
  readonly name: string;
  readonly path: string;
  readonly relPath: string;
  readonly parentId: string | null;
  readonly noteFolderId: string | null;
  readonly inNoteFolder: boolean;
  readonly pinned: boolean;
  readonly tags: readonly string[];
  readonly headings: readonly NoteHeadingRecord[];
  readonly content: string;
  readonly contentBytes: number;
  readonly etag: string;
  readonly modifiedAt: string;
  readonly lastOpenedMs: number;
}

export interface OfflineNotesUsage {
  readonly totalBytes: number;
  readonly noteCount: number;
  readonly maxBytes: number;
}

export type NoteHydrationMode = 'batch' | 'single_fallback';

export interface HydrateNotesResult {
  readonly mode: NoteHydrationMode;
  readonly hydratedIds: readonly string[];
  readonly missingIds: readonly string[];
  readonly evictedIds: readonly string[];
  readonly totalBytes: number;
  readonly noteCount: number;
  readonly aborted?: boolean;
}

/**
 * Lightweight Note metadata record returned for offline in-app Item Link and
 * `[[wikilink]]` resolution without loading Markdown bodies into JS memory.
 */
export interface CachedNoteLinkRecord {
  readonly noteId: string;
  readonly title: string;
  readonly name: string;
  readonly path: string;
  readonly relPath: string;
  readonly parentId: string | null;
  readonly inNoteFolder: boolean;
}

/** Copy shown whenever an online-only Notes action is tried without a connection. */
export const NEEDS_CONNECTION_LABEL = 'Needs connection';

export class NotesRequestError extends Error {
  readonly status: number;
  readonly code: string | undefined;

  constructor(status: number, message: string, code?: string) {
    super(message);
    this.name = 'NotesRequestError';
    this.status = status;
    this.code = code;
  }
}

/** `true` when an error looks like no connection rather than a server answer. */
export function isLikelyNotesNetworkError(error: unknown): boolean {
  if (!(error instanceof Error) || error instanceof NotesRequestError) {
    return false;
  }
  const msg = error.message.toLowerCase();
  return (
    error.name === 'TypeError' ||
    msg.includes('network') ||
    msg.includes('fetch') ||
    msg.includes('offline') ||
    msg.includes('timed out') ||
    msg.includes('connection')
  );
}

export function notesProblemMessage(error: unknown, fallback: string): string {
  const problem = error as { detail?: unknown; title?: unknown } | undefined;
  if (typeof problem?.detail === 'string' && problem.detail.trim()) {
    return problem.detail.trim();
  }
  if (typeof problem?.title === 'string' && problem.title.trim()) {
    return problem.title.trim();
  }
  return fallback;
}
