/**
 * Pure, framework-free Notes domain barrel.
 *
 * Intentionally never re-exports `./scratchpad-session` (which depends on
 * React, runtime context, queue, and sync).
 */
export { deriveNotePreview, noteListPreview } from './preview';
export {
  aggregateNoteTags,
  buildNotesFolderTree,
  buildNotesListQueryParams,
  compareNotesByRecent,
  countNoteItems,
  countNotesFromFolderList,
  deriveNoteFoldersFromItems,
  filterNoteItemsForScope,
  isNoteTrashEntry,
  noteFolderLabel,
  noteItemFromListed,
  noteItemFromOffline,
  orderNotesForScope,
  sortNoteItems,
  trashEntryFolder,
  trashEntryName,
} from './projections';
export {
  DEFAULT_NOTES_BATCH_SIZE,
  DEFAULT_NOTES_FALLBACK_CONCURRENCY,
  DEFAULT_OFFLINE_NOTES_MAX_BYTES,
  NOTE_FOLDER_LISTING_CONCURRENCY,
  NOTE_FOLDER_TREE_LIMIT,
  NOTES_FOLDERS_SNAPSHOT_KEY,
  NOTES_LAST_NOTE_KEY,
  NOTES_LAST_SCOPE_KEY,
  NOTES_PAGE_LIMIT,
  NOTES_QUERY_KEYS,
  OFFLINE_NOTE_PREVIEW_CHARS,
  SCRATCHPAD_OFFLINE_CACHE_KEY,
  noteRecoveryDraftKey,
} from './query-keys';
export {
  ALL_NOTES_SCOPE,
  PINNED_NOTES_SCOPE,
  RECENT_NOTES_SCOPE,
  RECENTLY_DELETED_SCOPE,
  SCRATCHPAD_SCOPE,
  isFolderScope,
  resolveInitialNotesScope,
} from './scopes';
export {
  applyInlineNoteTags,
  extractNoteTagsFromMarkdown,
  normalizeTagPath,
  noteMatchesAnyTag,
} from './tags';
export {
  NEEDS_CONNECTION_LABEL,
  NotesRequestError,
  isLikelyNotesNetworkError,
  notesProblemMessage,
  type CachedNoteLinkRecord,
  type HydrateNotesResult,
  type ListedNote,
  type NoteCounts,
  type NoteFolder,
  type NoteFolderList,
  type NoteHeadingRecord,
  type NoteHydrationMode,
  type NoteListItem,
  type NoteOfflineRecord,
  type NoteOfflineSummary,
  type NoteTrashItem,
  type NotesFolderTreeNode,
  type NotesLayout,
  type NotesListRequest,
  type NotesSort,
  type NotesTagCount,
  type OfflineNotesUsage,
  type ScratchpadDocument,
} from './types';
