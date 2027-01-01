import { SCRATCHPAD_OFFLINE_CACHE_KEY as REPLAY_SCRATCHPAD_OFFLINE_CACHE_KEY } from '../queue/notes-replay-rules';
import { deriveNotePreview as screenDeriveNotePreview } from '../screens/notes/formatting';
import { noteRecoveryDraftKey as screenNoteRecoveryDraftKey } from '../screens/notes/note-editor-controller';
import {
  applyInlineNoteTags as screenApplyInlineNoteTags,
  extractNoteTagsFromMarkdown as screenExtractNoteTagsFromMarkdown,
} from '../screens/notes/note-tags';
import {
  NOTES_QUERY_KEYS as SCREEN_NOTES_QUERY_KEYS,
  NotesRequestError as ScreenNotesRequestError,
  aggregateNoteTags as screenAggregateNoteTags,
  buildNotesFolderTree as screenBuildNotesFolderTree,
  buildNotesListQueryParams as screenBuildNotesListQueryParams,
  compareNotesByRecent as screenCompareNotesByRecent,
  countNoteItems as screenCountNoteItems,
  countNotesFromFolderList as screenCountNotesFromFolderList,
  deriveNoteFoldersFromItems as screenDeriveNoteFoldersFromItems,
  filterNoteItemsForScope as screenFilterNoteItemsForScope,
  isFolderScope as screenIsFolderScope,
  isLikelyNotesNetworkError as screenIsLikelyNotesNetworkError,
  isNoteTrashEntry as screenIsNoteTrashEntry,
  noteFolderLabel as screenNoteFolderLabel,
  noteItemFromListed as screenNoteItemFromListed,
  noteItemFromOffline as screenNoteItemFromOffline,
  noteListPreview as screenNoteListPreview,
  noteMatchesAnyTag as screenNoteMatchesAnyTag,
  normalizeTagPath as screenNormalizeTagPath,
  notesProblemMessage as screenNotesProblemMessage,
  orderNotesForScope as screenOrderNotesForScope,
  resolveInitialNotesScope as screenResolveInitialNotesScope,
  sortNoteItems as screenSortNoteItems,
  trashEntryFolder as screenTrashEntryFolder,
  trashEntryName as screenTrashEntryName,
} from '../screens/notes/notes-queries';
import {
  DEFAULT_NOTES_BATCH_SIZE as HYDRATOR_DEFAULT_NOTES_BATCH_SIZE,
  DEFAULT_NOTES_FALLBACK_CONCURRENCY as HYDRATOR_DEFAULT_NOTES_FALLBACK_CONCURRENCY,
  DEFAULT_OFFLINE_NOTES_MAX_BYTES as HYDRATOR_DEFAULT_OFFLINE_NOTES_MAX_BYTES,
} from '../storage/notes-offline-hydrator';
import { OFFLINE_NOTE_PREVIEW_CHARS as LIST_OFFLINE_NOTE_PREVIEW_CHARS } from '../storage/notes-offline-list';
import { SCRATCHPAD_OFFLINE_CACHE_KEY as SCRATCHPAD_SESSION_CACHE_KEY } from './scratchpad-session';

import {
  DEFAULT_NOTES_BATCH_SIZE,
  DEFAULT_NOTES_FALLBACK_CONCURRENCY,
  DEFAULT_OFFLINE_NOTES_MAX_BYTES,
  NOTES_QUERY_KEYS,
  NotesRequestError,
  OFFLINE_NOTE_PREVIEW_CHARS,
  SCRATCHPAD_OFFLINE_CACHE_KEY,
  aggregateNoteTags,
  applyInlineNoteTags,
  buildNotesFolderTree,
  buildNotesListQueryParams,
  compareNotesByRecent,
  countNoteItems,
  countNotesFromFolderList,
  deriveNoteFoldersFromItems,
  deriveNotePreview,
  extractNoteTagsFromMarkdown,
  filterNoteItemsForScope,
  isFolderScope,
  isLikelyNotesNetworkError,
  isNoteTrashEntry,
  noteFolderLabel,
  noteItemFromListed,
  noteItemFromOffline,
  noteListPreview,
  noteMatchesAnyTag,
  noteRecoveryDraftKey,
  normalizeTagPath,
  notesProblemMessage,
  orderNotesForScope,
  resolveInitialNotesScope,
  sortNoteItems,
  trashEntryFolder,
  trashEntryName,
} from './index';

describe('Notes pure module re-exports preserve zero-churn caller compatibility (#1759)', () => {
  it('re-exports identical symbol references from screens, formatting, tags, replay rules, scratchpad, and storage', () => {
    expect(SCREEN_NOTES_QUERY_KEYS).toBe(NOTES_QUERY_KEYS);
    expect(ScreenNotesRequestError).toBe(NotesRequestError);
    expect(screenIsLikelyNotesNetworkError).toBe(isLikelyNotesNetworkError);
    expect(screenNotesProblemMessage).toBe(notesProblemMessage);
    expect(screenIsFolderScope).toBe(isFolderScope);
    expect(screenResolveInitialNotesScope).toBe(resolveInitialNotesScope);
    expect(screenNoteListPreview).toBe(noteListPreview);
    expect(screenNoteItemFromListed).toBe(noteItemFromListed);
    expect(screenNoteItemFromOffline).toBe(noteItemFromOffline);
    expect(screenSortNoteItems).toBe(sortNoteItems);
    expect(screenCompareNotesByRecent).toBe(compareNotesByRecent);
    expect(screenOrderNotesForScope).toBe(orderNotesForScope);
    expect(screenNormalizeTagPath).toBe(normalizeTagPath);
    expect(screenNoteMatchesAnyTag).toBe(noteMatchesAnyTag);
    expect(screenFilterNoteItemsForScope).toBe(filterNoteItemsForScope);
    expect(screenCountNotesFromFolderList).toBe(countNotesFromFolderList);
    expect(screenCountNoteItems).toBe(countNoteItems);
    expect(screenAggregateNoteTags).toBe(aggregateNoteTags);
    expect(screenBuildNotesFolderTree).toBe(buildNotesFolderTree);
    expect(screenDeriveNoteFoldersFromItems).toBe(deriveNoteFoldersFromItems);
    expect(screenNoteFolderLabel).toBe(noteFolderLabel);
    expect(screenIsNoteTrashEntry).toBe(isNoteTrashEntry);
    expect(screenTrashEntryName).toBe(trashEntryName);
    expect(screenTrashEntryFolder).toBe(trashEntryFolder);
    expect(screenBuildNotesListQueryParams).toBe(buildNotesListQueryParams);

    expect(screenDeriveNotePreview).toBe(deriveNotePreview);
    expect(screenApplyInlineNoteTags).toBe(applyInlineNoteTags);
    expect(screenExtractNoteTagsFromMarkdown).toBe(extractNoteTagsFromMarkdown);
    expect(screenNoteRecoveryDraftKey).toBe(noteRecoveryDraftKey);

    expect(REPLAY_SCRATCHPAD_OFFLINE_CACHE_KEY).toBe(SCRATCHPAD_OFFLINE_CACHE_KEY);
    expect(SCRATCHPAD_SESSION_CACHE_KEY).toBe(SCRATCHPAD_OFFLINE_CACHE_KEY);

    expect(HYDRATOR_DEFAULT_OFFLINE_NOTES_MAX_BYTES).toBe(DEFAULT_OFFLINE_NOTES_MAX_BYTES);
    expect(HYDRATOR_DEFAULT_NOTES_BATCH_SIZE).toBe(DEFAULT_NOTES_BATCH_SIZE);
    expect(HYDRATOR_DEFAULT_NOTES_FALLBACK_CONCURRENCY).toBe(DEFAULT_NOTES_FALLBACK_CONCURRENCY);
    expect(LIST_OFFLINE_NOTE_PREVIEW_CHARS).toBe(OFFLINE_NOTE_PREVIEW_CHARS);
  });
});
