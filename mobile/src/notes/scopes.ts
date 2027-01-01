import type { NoteFolder } from './types';

/** All notes in the Notes tree, pinned floated to the top. */
export const ALL_NOTES_SCOPE = 'all';
/** Live non-trashed notes sorted strictly by `modified_at DESC` (no pin boost). */
export const RECENT_NOTES_SCOPE = 'recent';
/** Only pinned notes. */
export const PINNED_NOTES_SCOPE = 'pinned';
/** The Workspace `Scratchpad` (one live document, no list). */
export const SCRATCHPAD_SCOPE = 'scratchpad';
/** Recently deleted notes and note folders (online only). */
export const RECENTLY_DELETED_SCOPE = 'deleted';

const VIRTUAL_SCOPES: ReadonlySet<string> = new Set([
  ALL_NOTES_SCOPE,
  RECENT_NOTES_SCOPE,
  PINNED_NOTES_SCOPE,
  SCRATCHPAD_SCOPE,
  RECENTLY_DELETED_SCOPE,
]);

/** `true` for a scope that names a Note folder rather than a built-in view. */
export function isFolderScope(scopeId: string): boolean {
  return !VIRTUAL_SCOPES.has(scopeId);
}

/**
 * The scope to open on launch: the remembered one, or All notes when nothing is
 * remembered or the remembered folder has left the Notes tree.
 */
export function resolveInitialNotesScope(
  saved: string | null | undefined,
  folders: readonly NoteFolder[] | null,
): string {
  const value = typeof saved === 'string' ? saved.trim() : '';
  if (!value) {
    return ALL_NOTES_SCOPE;
  }
  if (!isFolderScope(value)) {
    return value;
  }
  if (!folders) {
    // Folders not loaded yet: keep the remembered folder until they are.
    return value;
  }
  return folders.slice(1).some((folder) => folder.id === value) ? value : ALL_NOTES_SCOPE;
}
