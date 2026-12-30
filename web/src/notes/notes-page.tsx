import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate, useRouter } from '@tanstack/react-router';
import {
  BookOpen,
  ChevronDown,
  ChevronLeft,
  FolderInput,
  LayoutTemplate,
  Pin,
  SquarePen,
  Trash2,
  X,
} from 'lucide-react';
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
} from 'react';
import { apiClient } from '../api/client';
import { newIdempotencyKey } from '../api/idempotency';
import { preferencesQuery, useCapabilities } from '../api/queries';
import { APIError, requireData } from '../api/result';
import { workspaceSessionHost } from '../session/host';
import { SelectionCount, useSelectionController } from '../components/selection';
import { Dialog } from '../components/ui/dialog';
import { EmptyState } from '../components/ui/empty-state';
import { IconButton } from '../components/ui/icon-button';
import { Popover } from '../components/ui/popover';
import { SidebarSettingsLink } from '../components/ui/sidebar-settings-link';
import { SplitPane } from '../components/ui/split-pane';
import { showToast } from '../components/ui/toast';
import { isIndexing, useListing } from '../drive/listing';
import {
  DriveShareDialog,
  TrashRevokeWarningDialog,
  runTrashImpactPreflight,
  useSharePolicy,
  useTrashWarningQueue,
  type ShareableItem,
  type TrashImpact,
} from '../drive/shares';
import { canTransferTo } from '../drive/transfer';
import { useDriveUploads } from '../drive/uploads';
import { useIsPhone } from '../lib/phone';
import { useAppActivityContext, useAppActivitySlotLifecycle } from '../shell/app-activity-context';
import {
  registerCreateHandlers,
  useCreateRegistry,
  type CreateActionSeed,
} from '../shell/create-actions';
import { PillarBar, PillarBarLead, PillarLayout } from '../shell/pillar-frame';
import { pillars } from '../shell/pillars';
import { useShellState } from '../shell/state';
import { useFixedKeys } from '../shortcuts/fixed-keys';
import { configuredShortcuts, shortcutBinding } from '../shortcuts/registry';
import { useShortcuts } from '../shortcuts/use-shortcuts';
import { useAddToTasksController } from '../tasks/add-to-tasks';
import {
  createNoteRequest,
  getNoteRequest,
  isNotesListQueryEnabled,
  orderNotesForView,
  serverSupportsNotesRecentView,
  toMarkdownFilename,
  useNoteFolderStatus,
  useNotesList,
  type ListedNote,
  type NoteDocument,
  type NoteFolder,
} from './api';
import {
  executeOptimisticNoteFolderRename,
  executeOptimisticNoteFolderTrash,
  executeOptimisticNotesPin,
  executeOptimisticNotesTrash,
} from './optimistic';
import { canShareNote, noteToShareableItem, type NoteMenuActions } from './note-actions';
import { NotesFolderPane } from './folder-pane';
import { RecentlyDeletedList } from './recently-deleted';
import {
  moveFolderWithUndo,
  moveNotesWithUndo,
  NoteMoveDialog,
  type MovableFolder,
  type MovableNote,
} from './move-dialog';
import { NoteRows, type FolderNavigation, type NotesView } from './navigation';
import {
  resolveNeighborNoteID,
  resolveNextNoteID,
  type NoteListHandle,
} from './notes-virtual-items';
import { NoteEditorPane, type NoteEditorHandle } from './note-editor-pane';
import { NotesViewMenu, useNotesPreferences } from './preferences';
import {
  discardIfBlank,
  noteToResume,
  readLastNote,
  rememberLastNote,
  validateWarmNote,
} from './resume';
import { sharedNoteSessionRegistry } from './use-note-session';
import { NotesScratchpadPane } from './scratchpad-pane';
import { TagBrowser } from './tag-browser';
import {
  isNoteSearchActive,
  NoteSearchResultList,
  type NoteSearchHit,
  type NoteSearchParams,
} from './search';
import { resolveSearchHitPinned } from './notes-swipe';
import { isVirtualInView, toggleNoteSearchTag } from './search-query';
import { NoteTemplateDialog } from './templates';
import { useMediaQuery } from './use-media-query';
import '../drive/drive.css';
import './notes.css';

const notesPillar = pillars.find((pillar) => pillar.path === '/notes')!;
const notesTrashToast = 'notes-trash';

/** Below this `#workspace-main` width (matching 1100px minus the 56px collapsed rail),
 * the folders pane folds into a picker at the top of the note list. Measuring the
 * real container width also intentionally folds the folders pane when an expanded
 * Navigation Rail (176px) leaves `< 1044px` at 1100–1220px window widths instead of
 * squeezing three panes. */
const NARROW_MAIN_WIDTH = 1044;
/** Fallback viewport query used only before `#workspace-main` is mounted. */
const narrowQuery = '(width < 1100px)';

function readWorkspaceMainWidth(): number | null {
  if (typeof document === 'undefined') return null;
  const main = document.getElementById('workspace-main');
  if (!main) return null;
  const width = main.getBoundingClientRect().width;
  return width > 0 ? width : null;
}

function useWorkspaceMainNarrow(): { narrow: boolean; ready: boolean } {
  const mediaNarrow = useMediaQuery(narrowQuery);
  const [measuredNarrow, setMeasuredNarrow] = useState<boolean | null>(() => {
    const width = readWorkspaceMainWidth();
    return width === null ? null : width < NARROW_MAIN_WIDTH;
  });
  const [layoutChecked, setLayoutChecked] = useState(() => measuredNarrow !== null);

  useLayoutEffect(() => {
    const main = document.getElementById('workspace-main');
    if (!main) {
      setMeasuredNarrow(null);
      setLayoutChecked(true);
      return;
    }
    const update = (width: number) => {
      if (width > 0) {
        setMeasuredNarrow(width < NARROW_MAIN_WIDTH);
      }
    };
    update(main.getBoundingClientRect().width);
    setLayoutChecked(true);
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const inlineSize = entry.borderBoxSize?.[0]?.inlineSize;
        update(inlineSize ?? entry.contentRect.width);
      }
    });
    observer.observe(main);
    return () => observer.disconnect();
  }, []);

  return { narrow: measuredNarrow ?? mediaNarrow, ready: layoutChecked };
}

function peekWarmResume(userID: string): { note: string; in?: string } | undefined {
  const pending = useCreateRegistry.getState().pendingRequest;
  if (pending && pending.action.startsWith('notes.')) return undefined;
  const last = readLastNote(userID);
  if (!last) return undefined;
  const warmDoc = sharedNoteSessionRegistry.peek(userID, last.note)?.session.getSnapshot().doc;
  return warmDoc?.in_note_folder ? last : undefined;
}

export function NotesPage({
  userID,
  search,
  noteId,
  openingLine: openingLineProp,
}: {
  userID: string;
  search: NoteSearchParams;
  noteId?: string;
  openingLine?: number;
}) {
  const activity = useAppActivityContext();
  const registerSlotResource = useAppActivitySlotLifecycle();
  const routeNoteID = noteId ?? activity?.params.noteId;
  const openingLine =
    openingLineProp ??
    (typeof activity?.search.line === 'number' ? activity.search.line : undefined);
  const { narrow: workspaceNarrow, ready: narrowReady } = useWorkspaceMainNarrow();
  const phone = useIsPhone();
  const narrow = phone || workspaceNarrow;
  const arrivedBare = !routeNoteID && Object.values(search).every((value) => value === undefined);
  const [warmResume, setWarmResume] = useState<{ note: string; in?: string } | undefined>(() =>
    arrivedBare && !narrow ? peekWarmResume(userID) : undefined,
  );
  const [warmValidation, setWarmValidation] = useState<{ note: string; seq: number } | null>(() =>
    warmResume ? { note: warmResume.note, seq: 1 } : null,
  );
  const [coldResumeSeq, setColdResumeSeq] = useState(0);
  // Recently deleted never shows a note beside it, even from a link that names one.
  const noteID =
    search.in === 'deleted'
      ? undefined
      : (routeNoteID ?? (arrivedBare && !narrow ? warmResume?.note : undefined));
  const navigate = useNavigate();
  const router = useRouter();
  const queryClient = useQueryClient();
  const { canWrite, canDelete, readOnly } = useDriveUploads();
  const { enabled: sharingEnabled } = useSharePolicy(userID);
  const noteTasks = useAddToTasksController(userID, null);
  const foldersScreen = phone && search.view === 'folders' && !noteID;
  const scratchpadView = search.view === 'scratchpad' && !noteID && search.in !== 'deleted';
  // A note whose title gets focus once it opens: a new note, or one picked to rename.
  const [focusTitleID, setFocusTitleID] = useState<string | null>(null);
  const [rowFocus, setRowFocus] = useState<string>();
  const [moving, setMoving] = useState<readonly MovableNote[]>();
  const [movingFolder, setMovingFolder] = useState<MovableFolder>();
  const [renamingFolder, setRenamingFolder] = useState<NoteFolder>();
  const [sharing, setSharing] = useState<ShareableItem>();
  type TrashableNote = {
    id: string;
    title: string;
    parent_id?: string | null;
    pinned?: boolean;
    path?: string;
  };
  type PendingNotesTrashWarning = {
    notes: readonly TrashableNote[];
    fromList: boolean;
    impact?: TrashImpact;
    resolve?: (trashed: boolean) => void;
  };
  const {
    head: trashWarning,
    enqueue: enqueueNotesTrashWarning,
    shift: shiftNotesTrashWarning,
    clear: clearNotesTrashWarnings,
  } = useTrashWarningQueue<PendingNotesTrashWarning>();
  const [searchPinOverrides, setSearchPinOverrides] = useState<Record<string, boolean>>({});
  useEffect(() => {
    setSearchPinOverrides({});
  }, [userID]);
  const editor = useRef<NoteEditorHandle>(null);
  const deletingIDsRef = useRef(new Set<string>());
  const [openFolders, setOpenFolders] = useState<Record<string, boolean>>({});
  const [pickerOpen, setPickerOpen] = useState(false);
  const popoverSuppressFinalFocusRef = useRef(false);
  const [templateParent, setTemplateParent] = useState<string>();
  const [newFolderDialog, setNewFolderDialog] = useState<{ parent: NoteFolder; title: string }>();
  const [newFolderSeed, setNewFolderSeed] = useState('');
  const dragged = useRef<
    | { kind: 'notes'; items: readonly ListedNote[] }
    | { kind: 'folder'; folder: MovableFolder }
    | null
  >(null);
  const [dropTargetID, setDropTargetID] = useState<string>();

  const foldersQuery = useNoteFolderStatus(userID);
  const capabilitiesQuery = useCapabilities(userID);
  const serverSupportsRecent = serverSupportsNotesRecentView(capabilitiesQuery.data);
  const prefs = useNotesPreferences(userID);
  const folders = foldersQuery.data?.items ?? [];
  const formerFolders = foldersQuery.data?.former_folders ?? [];
  const counts = useMemo(
    () =>
      new Map(
        (foldersQuery.data?.note_counts ?? []).map((count) => [count.folder_id, count.count]),
      ),
    [foldersQuery.data?.note_counts],
  );
  const totalCount = useMemo(
    () => [...counts.values()].reduce((sum, count) => sum + count, 0),
    [counts],
  );
  const pinnedCount = foldersQuery.data?.pinned_count ?? 0;
  const root = folders[0];

  // `in` in the URL says what the list shows, so reload and Back keep it.
  // A note opened from elsewhere (a link, the palette, Drive) shows its own folder.
  const [openedNote, setOpenedNote] = useState<{ id: string; parent: string; path: string }>();
  const openedParent = noteID && openedNote?.id === noteID ? openedNote.parent : undefined;
  const deletedView = search.in === 'deleted';
  const recentView = search.in === 'recent';
  const pinnedView = search.in === 'pinned';
  const selectedID = isVirtualInView(search.in)
    ? undefined
    : (search.in ?? openedParent ?? root?.id);
  const selectedRoot = folders.find((folder) => folder.id === selectedID);
  const selectedListing = useListing(
    userID,
    selectedID,
    true,
    undefined,
    Boolean(selectedID) && !selectedRoot,
  );
  const crumbs = useMemo(
    () => selectedListing.data?.pages[0]?.breadcrumbs ?? [],
    [selectedListing.data?.pages],
  );
  // A stale link can name a folder that has since left the Notes tree; offer no New folder or New note there.
  const insideNotes =
    Boolean(selectedRoot) ||
    crumbs.some((crumb) => folders.some((folder) => folder.id === crumb.id));
  const selectedFolder: NoteFolder | undefined =
    selectedID === undefined
      ? undefined
      : (selectedRoot ?? {
          id: selectedID,
          name: crumbs.at(-1)?.name ?? '',
          path: crumbs.map((crumb) => crumb.name).join('/'),
        });
  const ancestors = useMemo(() => new Set(crumbs.slice(0, -1).map((crumb) => crumb.id)), [crumbs]);
  const view: NotesView = selectedFolder
    ? { kind: 'folder', folder: selectedFolder }
    : recentView
      ? { kind: 'recent' }
      : pinnedView
        ? { kind: 'pinned' }
        : { kind: 'all' };
  const linkIn = selectedFolder
    ? selectedFolder.id
    : recentView
      ? 'recent'
      : pinnedView
        ? 'pinned'
        : 'all';
  const createParent = deletedView
    ? undefined
    : selectedFolder
      ? insideNotes
        ? selectedFolder
        : undefined
      : root;
  // New folder stays in the folders pane while Recently deleted shows, and makes a top-level folder.
  const folderParent = deletedView ? root : createParent;

  const { data: userPreferences } = useQuery(preferencesQuery(userID));
  const noteShortcuts = useMemo(
    () => configuredShortcuts(userPreferences?.shortcuts).filter(({ scope }) => scope === 'Notes'),
    [userPreferences?.shortcuts],
  );

  const indexing = isIndexing(foldersQuery.error);
  const searching = isNoteSearchActive(search);

  const listParentID = view.kind === 'folder' ? view.folder.id : undefined;
  const notesQuery = useNotesList(userID, {
    view: view.kind === 'recent' ? 'recent' : 'all',
    sort: view.kind === 'recent' ? 'modified' : prefs.sort,
    parentID: listParentID,
    direct: Boolean(listParentID),
    preview: true,
    enabled: isNotesListQueryEnabled({
      hasRoot: Boolean(root),
      deletedView,
      viewKind: view.kind,
      capabilitiesPending: capabilitiesQuery.isPending,
    }),
    pinned: view.kind === 'pinned',
    serverRecent: serverSupportsRecent,
  });
  const rawNotes = useMemo(
    () => notesQuery.data?.pages.flatMap((page) => page.items ?? []) ?? [],
    [notesQuery.data],
  );
  const {
    ordered: orderedNotes,
    pinned: pinnedNotes,
    others: otherNotes,
  } = useMemo(
    () => orderNotesForView(rawNotes, view.kind, serverSupportsRecent),
    [rawNotes, view.kind, serverSupportsRecent],
  );

  // Authoritative pinned set for Notes Search / Tagged results (`NoteSearchHit` has no `pinned` field).
  const pinnedSearchQuery = useNotesList(userID, {
    view: 'all',
    sort: prefs.sort,
    preview: false,
    pinned: true,
    enabled: searching && Boolean(root) && !deletedView,
  });
  const {
    hasNextPage: pinnedHasNextPage,
    isFetchingNextPage: pinnedIsFetchingNextPage,
    fetchNextPage: fetchNextPinnedPage,
  } = pinnedSearchQuery;
  useEffect(() => {
    if (!searching || !pinnedHasNextPage || pinnedIsFetchingNextPage) return;
    void fetchNextPinnedPage();
  }, [fetchNextPinnedPage, pinnedHasNextPage, pinnedIsFetchingNextPage, searching]);
  const pinnedSearchIDs = useMemo(
    () =>
      new Set(
        pinnedSearchQuery.data?.pages.flatMap((page) =>
          (page.items ?? []).map((note) => note.id),
        ) ?? [],
      ),
    [pinnedSearchQuery.data],
  );
  const pinnedSearchReady =
    (foldersQuery.isSuccess && pinnedCount === 0) ||
    (pinnedSearchQuery.isSuccess && !pinnedSearchQuery.hasNextPage);

  const selectionResetKey = `${userID}|${deletedView ? 'deleted' : view.kind === 'folder' ? view.folder.id : view.kind}|${view.kind === 'recent' ? 'modified' : prefs.sort}|${searching ? 'search' : 'list'}`;
  const selectionResetKeyRef = useRef(selectionResetKey);
  selectionResetKeyRef.current = selectionResetKey;
  const trashContextRef = useRef({ noteID, searching, orderedNotes, search });
  trashContextRef.current = { noteID, searching, orderedNotes, search };
  const selection = useSelectionController<ListedNote>({
    items: orderedNotes,
    getKey: (note) => note.id,
    resetKey: selectionResetKey,
    enabled: Boolean(root) && !deletedView && !searching && !foldersScreen,
    openLinkSelector: '.notes-list-link',
    focusSelector: '.notes-list-link',
    ignoreSelector: '.notes-pin, .notes-row-menu',
    longPress: true,
  });

  // Keep the open note as the initial single selection / Shift-click anchor
  // when arriving by URL, reload, resume, or New note.
  const syncedNoteKeyRef = useRef('');
  useEffect(() => {
    if (!noteID || deletedView || searching) {
      syncedNoteKeyRef.current = '';
      return;
    }
    const key = `${selectionResetKey}|${noteID}`;
    if (syncedNoteKeyRef.current === key) return;
    if (!orderedNotes.some((note) => note.id === noteID)) return;
    syncedNoteKeyRef.current = key;
    if (!selection.hasSelection) selection.setSingle(noteID);
  }, [noteID, deletedView, searching, selectionResetKey, orderedNotes, selection]);

  // Searching leaves the open note and the folders where they are.
  function updateSearch(next: NoteSearchParams, replace = false) {
    void navigate({
      to: noteID ? '/notes/$noteId' : '/notes',
      params: noteID ? { noteId: noteID } : undefined,
      // A search or tag leaves Recently deleted for the notes it finds.
      search: { ...next, in: search.in === 'deleted' ? undefined : search.in },
      replace,
    });
  }

  function clearSearch() {
    updateSearch({});
    useShellState.getState().focusHeaderSearch('notes', { open: false });
  }

  // The list stays mounted under the results, and Escape brings back the same
  // scroll position it had when the search began.
  const listNav = useRef<HTMLElement>(null);
  const noteListHandleRef = useRef<NoteListHandle | null>(null);
  const listScroll = useRef(0);
  useLayoutEffect(() => {
    if (!searching && listNav.current) listNav.current.scrollTop = listScroll.current;
  }, [searching]);

  // Close portaled folder picker when Notes hides under <Activity mode="hidden"> or unmounts.
  useEffect(() => () => setPickerOpen(false), []);
  useEffect(() => {
    clearNotesTrashWarnings();
  }, [clearNotesTrashWarnings, selectionResetKey]);

  function closePickerForAction(suppressFinalFocus: boolean) {
    if (!pickerOpen) return;
    popoverSuppressFinalFocusRef.current = suppressFinalFocus;
    setPickerOpen(false);
  }

  function showView(next: string | undefined) {
    setPickerOpen(false);
    // A folder picked on the phone's folders screen opens its list, and Back
    // from that list returns to the folders.
    if (foldersScreen) fromFolders.current = true;
    // Recently deleted closes the open note: a live note beside the deleted
    // ones would read as one of them. It has no search either.
    if (next === 'deleted') {
      void navigate({ to: '/notes', search: { in: next } });
      return;
    }
    void navigate({
      to: noteID ? '/notes/$noteId' : '/notes',
      params: noteID ? { noteId: noteID } : undefined,
      // A search scoped to "This folder" follows the newly chosen folder.
      search: {
        ...search,
        view: undefined,
        in: next,
        folder: search.folder && !isVirtualInView(next) ? (next ?? root?.id) : undefined,
      },
    });
  }

  // A link that opens a note inside Recently deleted shows the list alone.
  useEffect(() => {
    if (deletedView && routeNoteID)
      void navigate({ to: '/notes', search: { in: 'deleted' }, replace: true });
  }, [deletedView, routeNoteID, navigate]);

  // The phone's screens are history entries, so the back buttons, the
  // browser's Back and the back gesture all return to the screen before.
  const fromFolders = useRef(false);
  useEffect(() => {
    if (foldersScreen) fromFolders.current = false;
  }, [foldersScreen]);
  function showFolders() {
    if (fromFolders.current) router.history.back();
    else void navigate({ to: '/notes', search: { ...search, view: 'folders' } });
  }
  // A note opened from the list goes back to it; one reached another way
  // (a link, a reload) goes to its list.
  const fromList = useRef(false);
  const shownNote = useRef(noteID);
  useEffect(() => {
    if (noteID !== shownNote.current) fromList.current = !shownNote.current && Boolean(noteID);
    shownNote.current = noteID;
  }, [noteID]);
  // When Notes hides under `<Activity mode="hidden">` and later returns via
  // `lastUrlByApp`, the immediately preceding browser history entry is the
  // other App rather than the Notes list or folders screen.
  useEffect(
    () => () => {
      fromList.current = false;
      fromFolders.current = false;
    },
    [],
  );
  function openScratchpad() {
    setPickerOpen(false);
    if (foldersScreen) fromFolders.current = true;
    void navigate({
      to: '/notes',
      search: { in: search.in === 'deleted' ? undefined : search.in, view: 'scratchpad' },
    });
  }

  function backToList() {
    if (fromList.current) router.history.back();
    else void navigate({ to: '/notes', search: { ...search, view: undefined } });
  }
  // On a phone the page itself scrolls. The list keeps its place while a note
  // or the folders are on screen, and those open at the top.
  const phoneScreen = !phone
    ? undefined
    : noteID || scratchpadView
      ? 'note'
      : foldersScreen
        ? 'folders'
        : 'list';
  const listScrollY = useRef(0);
  const shownScreen = useRef(phoneScreen);
  useEffect(() => {
    if (phoneScreen !== 'list') return;
    const remember = () => {
      if (shownScreen.current === 'list') listScrollY.current = window.scrollY;
    };
    window.addEventListener('scroll', remember, { passive: true });
    return () => window.removeEventListener('scroll', remember);
  }, [phoneScreen]);
  const phoneScrollContextRef = useRef({ noteID, openingLine, focusTitleID });
  phoneScrollContextRef.current = { noteID, openingLine, focusTitleID };
  useLayoutEffect(() => {
    const was = shownScreen.current;
    shownScreen.current = phoneScreen;
    if (!was || was === phoneScreen) return;
    if (phoneScreen === 'note') {
      const ctx = phoneScrollContextRef.current;
      const isAutoFocusTitle = Boolean(ctx.noteID && ctx.focusTitleID === ctx.noteID);
      const keepEditorScroll = !isAutoFocusTitle && Boolean(ctx.openingLine);
      if (keepEditorScroll) return;
    }
    const top = phoneScreen === 'list' ? listScrollY.current : 0;
    window.scrollTo(0, top);
    // The router puts the page at the top after each history step; put it
    // back once that is done.
    const frame = requestAnimationFrame(() => window.scrollTo(0, top));
    return () => cancelAnimationFrame(frame);
  }, [phoneScreen]);

  async function refresh() {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ['notes', userID] }),
      queryClient.invalidateQueries({ queryKey: ['drive', userID] }),
    ]);
  }

  // Notes made with New note, until each is opened and then left: one left
  // empty goes to Trash. `seen` waits for it to open, so a second New note
  // made before the first one opened does not discard the first. Notes given
  // an explicit title (via `create:note <title>`) are kept even if empty.
  const fresh = useRef<{ id: string; name: string; seen: boolean }[]>([]);
  const createNote = useMutation({
    mutationFn: ({
      parentID,
      title,
    }: {
      parentID: string;
      title?: string;
      inFolderID?: string;
    }) => {
      const trimmed = title?.trim();
      return createNoteRequest({
        parentID,
        name: trimmed ? toMarkdownFilename(trimmed) : undefined,
        autoNumber: Boolean(trimmed),
        idempotencyKey: newIdempotencyKey(),
      });
    },
    onSuccess: (created, variables) => {
      if (!variables.title?.trim()) {
        fresh.current = [...fresh.current, { id: created.id, name: created.name, seen: false }];
      }
      setFocusTitleID(created.id);
      void refresh();
      void navigate({
        to: '/notes/$noteId',
        params: { noteId: created.id },
        search: { in: variables.inFolderID ?? (search.in === 'deleted' ? undefined : search.in) },
      });
    },
    onError: (reason) => {
      showToast({
        message: 'Could not create the note.',
        detail: reason instanceof Error ? reason.message : undefined,
        tone: 'error',
      });
    },
  });

  const noteTargetParent = createParent ?? root;
  const folderTargetParent = folderParent ?? root;

  const notesCreateRef = useRef({
    newNote: (_seed?: CreateActionSeed) => {},
    newFolder: (_seed?: CreateActionSeed) => {},
    fromTemplate: () => {},
  });
  notesCreateRef.current = {
    newNote: (seed?: CreateActionSeed) => {
      if (createNote.isPending) return;
      if (foldersQuery.isPending || capabilitiesQuery.isPending) {
        useCreateRegistry.getState().queuePendingCreate('notes.newNote', seed);
        return;
      }
      if (canWrite && noteTargetParent && !indexing) {
        const title = seed?.title?.trim();
        createNote.mutate({ parentID: noteTargetParent.id, title: title || undefined });
      }
    },
    newFolder: (seed?: CreateActionSeed) => {
      if (foldersQuery.isPending || capabilitiesQuery.isPending) {
        useCreateRegistry.getState().queuePendingCreate('notes.newFolder', seed);
        return;
      }
      if (canWrite && folderTargetParent && !indexing) {
        setNewFolderSeed(seed?.title?.trim() ?? '');
        setNewFolderDialog({ parent: folderTargetParent, title: 'New folder' });
      }
    },
    fromTemplate: () => {
      if (foldersQuery.isPending || capabilitiesQuery.isPending) {
        useCreateRegistry.getState().queuePendingCreate('notes.fromTemplate');
        return;
      }
      if (canWrite && prefs.templatesFolderID && noteTargetParent && !indexing) {
        setTemplateParent(noteTargetParent.id);
      }
    },
  };
  useEffect(
    () =>
      registerCreateHandlers({
        'notes.newNote': (seed) => notesCreateRef.current.newNote(seed),
        'notes.newFolder': (seed) => notesCreateRef.current.newFolder(seed),
        'notes.fromTemplate': () => notesCreateRef.current.fromTemplate(),
      }),
    [],
  );

  useLayoutEffect(() => {
    const initialLoading = foldersQuery.isPending || capabilitiesQuery.isPending;
    useCreateRegistry.getState().setPillarAvailability('notes', {
      'notes.newNote': {
        disabled:
          !canWrite || (!initialLoading && !noteTargetParent) || createNote.isPending || indexing,
      },
      'notes.newFolder': {
        disabled: !canWrite || (!initialLoading && !folderTargetParent) || indexing,
      },
      'notes.fromTemplate': {
        hidden: !prefs.templatesFolderID,
        disabled: !canWrite || (!initialLoading && !noteTargetParent) || indexing,
      },
    });
  }, [
    canWrite,
    foldersQuery.isPending,
    capabilitiesQuery.isPending,
    noteTargetParent,
    folderTargetParent,
    createNote.isPending,
    indexing,
    prefs.templatesFolderID,
  ]);
  useEffect(() => () => useCreateRegistry.getState().clearPillarAvailability('notes'), []);

  const pendingCreate = useCreateRegistry((s) => s.pendingRequest);
  useEffect(() => {
    if (!pendingCreate || !foldersQuery.isSuccess || capabilitiesQuery.isPending || indexing)
      return;
    if (pendingCreate.action === 'notes.newNote') {
      useCreateRegistry.getState().clearPendingCreate(pendingCreate.id);
      notesCreateRef.current.newNote(pendingCreate.seed);
    } else if (pendingCreate.action === 'notes.newFolder') {
      useCreateRegistry.getState().clearPendingCreate(pendingCreate.id);
      notesCreateRef.current.newFolder(pendingCreate.seed);
    } else if (pendingCreate.action === 'notes.fromTemplate') {
      useCreateRegistry.getState().clearPendingCreate(pendingCreate.id);
      notesCreateRef.current.fromTemplate();
    }
  }, [
    pendingCreate,
    foldersQuery.isSuccess,
    capabilitiesQuery.isPending,
    indexing,
    canWrite,
    noteTargetParent,
    folderTargetParent,
    prefs.templatesFolderID,
  ]);

  const dialogOpen =
    Boolean(moving) ||
    Boolean(movingFolder) ||
    Boolean(renamingFolder) ||
    Boolean(templateParent) ||
    Boolean(newFolderDialog) ||
    Boolean(trashWarning);

  useShortcuts(
    (action) => {
      if (action === 'notes.new' && canWrite && createParent && !createNote.isPending) {
        createNote.mutate({ parentID: createParent.id });
        return;
      }
      if (action === 'notes.trash') {
        if (!canDelete || !root || deletedView || searching || foldersScreen || scratchpadView)
          return;
        if (document.querySelector('[role="menu"]')) return;
        const container = listNav.current;
        const active =
          document.activeElement instanceof HTMLElement ? document.activeElement : null;
        if (!container || !active || !container.contains(active)) return;
        const listRoot = container.querySelector<HTMLElement>('[data-testid="notes-list"]');
        if (!listRoot || !listRoot.contains(active) || !active.matches('.notes-list-link')) return;
        const rowID = active.closest<HTMLElement>('[data-note-id]')?.dataset.noteId;
        if (!rowID) return;
        if (selection.count >= 2 && selection.isSelected(rowID)) {
          void removeNotes(selection.selectedItems, true);
          return;
        }
        const note = orderedNotes.find((item) => item.id === rowID);
        if (note) void removeNote(note, true);
      }
    },
    dialogOpen,
    noteShortcuts,
  );

  useFixedKeys(
    'Notes',
    (event, { opener }) => {
      if (!root || deletedView || searching || foldersScreen || dialogOpen) return false;
      const container = listNav.current;
      if (!container) return false;

      const openerRow = opener?.closest<HTMLElement>('[data-note-id]') ?? null;
      const openerID =
        openerRow && container.contains(openerRow) ? openerRow.dataset.noteId : undefined;
      const singleSelectedID = selection.count === 1 ? selection.selectedItems[0]?.id : undefined;
      const listedNoteID =
        noteID && orderedNotes.some((item) => item.id === noteID) ? noteID : undefined;
      const activeID = openerID ?? singleSelectedID ?? listedNoteID;

      if (
        event.key.toLowerCase() === 'a' &&
        (event.ctrlKey || event.metaKey) &&
        !event.altKey &&
        !event.shiftKey
      ) {
        if (orderedNotes.length === 0) return false;
        event.preventDefault();
        selection.selectAll(true);
        return 'restore-focus';
      }

      const step = { ArrowDown: 1, ArrowUp: -1, Home: -Infinity, End: Infinity }[event.key];
      if (step !== undefined && !event.altKey && !event.ctrlKey && !event.metaKey) {
        const nextID = resolveNextNoteID(orderedNotes, activeID, step);
        if (!nextID) return false;
        event.preventDefault();
        noteListHandleRef.current?.scrollToNote(nextID, {
          focus: true,
          focusTarget: 'link',
          align: 'auto',
        });
        if (event.shiftKey) {
          if (!selection.anchor && activeID) selection.setSingle(activeID);
          selection.select(nextID, 'range');
        } else {
          selection.setSingle(nextID);
        }
        return 'keep-focus';
      }

      if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return false;

      if (event.key.toLowerCase() === 'x' && activeID) {
        event.preventDefault();
        selection.select(activeID, 'toggle');
        return 'restore-focus';
      }

      if (event.key === 'Enter' && activeID) {
        event.preventDefault();
        selection.setSingle(activeID);
        void navigate({
          to: '/notes/$noteId',
          params: { noteId: activeID },
          search: { in: linkIn },
        });
        return 'restore-focus';
      }

      return false;
    },
    Boolean(root) && !deletedView && !searching && !foldersScreen && !dialogOpen,
  );

  function nextPinnedFocusAfterUnpin(targetIDs: ReadonlySet<string>): string | undefined {
    if (view.kind !== 'pinned' || targetIDs.size === 0) return undefined;
    return resolveNeighborNoteID(orderedNotes, targetIDs);
  }

  const pin = useMutation({
    mutationFn: (
      note: Pick<ListedNote, 'id' | 'pinned'> & {
        title?: string;
        focusNext?: string;
        fullNote?: ListedNote;
      },
    ) => {
      if (note.focusNext) setRowFocus(note.focusNext);
      const full = listed(note.id) ?? note.fullNote;
      return executeOptimisticNotesPin(queryClient, userID, {
        notes: [note],
        pinned: !note.pinned,
        fullNotes: full ? [full] : undefined,
      });
    },
  });

  const batchPin = useMutation({
    mutationFn: ({
      notes: targetNotes,
      pinned,
      focusNext,
    }: {
      notes: readonly ListedNote[];
      pinned: boolean;
      focusNext?: string;
    }) => {
      if (focusNext) setRowFocus(focusNext);
      return executeOptimisticNotesPin(queryClient, userID, {
        notes: targetNotes,
        pinned,
        fullNotes: targetNotes,
      });
    },
  });

  const dropMove = useMutation({
    mutationFn: async (
      task:
        | { kind: 'notes'; notes: readonly ListedNote[]; folder: NoteFolder }
        | { kind: 'folder'; source: MovableFolder; folder: NoteFolder },
    ) => {
      if (task.kind === 'notes') {
        const includesOpen = Boolean(noteID && task.notes.some((note) => note.id === noteID));
        if (includesOpen && editor.current && !(await editor.current.flush())) {
          throw new Error('Finish saving the note before moving it.');
        }
        await moveNotesWithUndo({
          notes: task.notes,
          destination: task.folder.id,
          destinationName: task.folder.name,
          queryClient,
          userID,
          after: refresh,
        });
        if (task.notes.length > 1 || task.notes.some((note) => selection.isSelected(note.id))) {
          selection.clear();
        }
        return;
      }
      const holdsOpenNote =
        Boolean(noteID) &&
        openedNote?.id === noteID &&
        Boolean(openedNote?.path.startsWith(task.source.path + '/'));
      if (holdsOpenNote && editor.current && !(await editor.current.flush())) {
        throw new Error('Finish saving the note before moving its folder.');
      }
      await moveFolderWithUndo({
        folder: task.source,
        destination: task.folder.id,
        destinationName: task.folder.name,
        queryClient,
        userID,
        after: refresh,
      });
      setOpenFolders((previous) => ({ ...previous, [task.folder.id]: true }));
    },
  });

  const dropBlank = useCallback(
    (made: { id: string; name: string }) => {
      void discardIfBlank(made)
        .then((removed) => {
          if (removed)
            void Promise.all([
              queryClient.invalidateQueries({ queryKey: ['notes', userID] }),
              queryClient.invalidateQueries({ queryKey: ['drive', userID] }),
            ]);
        })
        .catch(() => {
          /* It stays as an empty note; nothing is lost. */
        });
    },
    [queryClient, userID],
  );
  useEffect(() => {
    const left = fresh.current.filter((made) => made.seen && made.id !== noteID);
    fresh.current = fresh.current.filter((made) => !left.includes(made));
    for (const made of fresh.current) if (made.id === noteID) made.seen = true;
    for (const made of left) dropBlank(made);
  }, [noteID, dropBlank]);
  // Discard blank untitled notes when leaving Notes for good (slot eviction,
  // sign-out, or page reload/close), never when merely switching Apps while
  // `<Activity>` keeps the blank note alive. Keep the slot registration intact
  // across `<Activity mode="hidden">` so eviction and `pagehide` still run it.
  const dropBlankRef = useRef(dropBlank);
  dropBlankRef.current = dropBlank;
  const freshSlotResourceUnsubRef = useRef<(() => void) | null>(null);
  useEffect(() => {
    const discardRemaining = () => {
      const left = fresh.current;
      fresh.current = [];
      for (const made of left) dropBlankRef.current(made);
    };
    const discardBlankOnPageHide = () => {
      const left = fresh.current;
      if (left.length === 0) return;
      const blankIDs: string[] = [];
      for (const made of left) {
        const entry = sharedNoteSessionRegistry.peek(userID, made.id);
        const snap = entry?.session.getSnapshot();
        if (snap?.doc && snap.doc.name === made.name && entry!.session.draft().trim() === '') {
          blankIDs.push(made.id);
        }
      }
      fresh.current = [];
      if (blankIDs.length === 0 || typeof fetch !== 'function') return;
      void fetch('/api/v1/drive/trash', {
        method: 'POST',
        credentials: 'same-origin',
        keepalive: true,
        headers: {
          'Content-Type': 'application/json',
          'X-Outpost-Tab-ID': workspaceSessionHost.getTabID(),
          'X-Outpost-Activity': 'background',
        },
        body: JSON.stringify({ item_ids: blankIDs }),
      }).catch(() => undefined);
    };
    if (registerSlotResource) {
      if (!freshSlotResourceUnsubRef.current) {
        freshSlotResourceUnsubRef.current = registerSlotResource({
          destroy: () => {
            freshSlotResourceUnsubRef.current = null;
            discardRemaining();
          },
          onPageHide: discardBlankOnPageHide,
        });
      }
      return;
    }
    return discardRemaining;
  }, [registerSlotResource, userID]);

  // Pick up where you left off: on a wide screen, arriving at Notes with
  // nothing chosen opens the last note and its list, or the most recent note.
  const resumed = useRef(false);
  // React <Suspense> hides a mounted Pillar instead of unmounting it while a
  // sibling lazy Pillar chunk loads. If the user returns to `/notes` before
  // that chunk commits, React unhides this same `NotesPage` instance and
  // re-runs its layout effects (normal effects whose inputs didn't change
  // stay mounted and don't re-run). When a reveal lands bare on a wide screen,
  // resume directly from here and trigger warm validation or cold lookup.
  const resumeContextRef = useRef({ arrivedBare, narrow, userID, navigate });
  resumeContextRef.current = { arrivedBare, narrow, userID, navigate };
  const suspendedRef = useRef(false);
  useLayoutEffect(() => {
    if (suspendedRef.current) {
      suspendedRef.current = false;
      const {
        arrivedBare: isBare,
        narrow: fallbackNarrow,
        userID: currentUserID,
        navigate: currentNavigate,
      } = resumeContextRef.current;
      const mainWidth = readWorkspaceMainWidth();
      const isNarrow = mainWidth !== null ? mainWidth < NARROW_MAIN_WIDTH : fallbackNarrow;
      if (isBare && !isNarrow) {
        const nextWarm = peekWarmResume(currentUserID);
        if (nextWarm) {
          resumed.current = true;
          setWarmResume(nextWarm);
          setWarmValidation((previous) => ({ note: nextWarm.note, seq: (previous?.seq ?? 0) + 1 }));
          void currentNavigate({
            to: '/notes/$noteId',
            params: { noteId: nextWarm.note },
            search: { in: nextWarm.in },
            replace: true,
          });
        } else {
          resumed.current = false;
          setWarmResume(undefined);
          setColdResumeSeq((seq) => seq + 1);
        }
      }
    }
    return () => {
      suspendedRef.current = true;
    };
  }, []);
  useEffect(() => {
    if (routeNoteID) setWarmResume(undefined);
  }, [routeNoteID]);
  useEffect(() => {
    if (noteID)
      rememberLastNote(userID, {
        note: noteID,
        in: search.in === 'deleted' ? undefined : search.in,
      });
  }, [userID, noteID, search.in]);
  useLayoutEffect(() => {
    if (resumed.current || !warmResume || !arrivedBare || !narrowReady || narrow) return;
    resumed.current = true;
    void navigate({
      to: '/notes/$noteId',
      params: { noteId: warmResume.note },
      search: { in: warmResume.in },
      replace: true,
    });
  }, [warmResume, arrivedBare, narrowReady, narrow, navigate]);
  // Revalidate a warm-resumed note in the background so a note trashed or moved
  // out of Notes (for example from Drive or another tab) falls back to the most
  // recent valid note just like the cold `noteToResume` path.
  useEffect(() => {
    if (!warmValidation) return;
    const warmNoteID = warmValidation.note;
    const abort = new AbortController();
    void validateWarmNote(warmNoteID, abort.signal)
      .then((valid) => {
        if (abort.signal.aborted || valid) return;
        sharedNoteSessionRegistry.evict(userID, warmNoteID);
        if (router.state.location.pathname !== `/notes/${warmNoteID}`) return;
        return noteToResume(userID, abort.signal).then((fallback) => {
          if (abort.signal.aborted || router.state.location.pathname !== `/notes/${warmNoteID}`)
            return;
          if (fallback && fallback.note !== warmNoteID) {
            void navigate({
              to: '/notes/$noteId',
              params: { noteId: fallback.note },
              search: { in: fallback.in },
              replace: true,
            });
          } else {
            void navigate({ to: '/notes', replace: true });
          }
        });
      })
      .catch(() => {
        /* Keep current view if offline. */
      });
    return () => abort.abort();
  }, [warmValidation, userID, router, navigate]);
  useEffect(() => {
    if (resumed.current || !foldersQuery.isSuccess || !narrowReady) return;
    resumed.current = true;
    const pending = useCreateRegistry.getState().pendingRequest;
    if (pending && pending.action.startsWith('notes.')) return;
    if (!arrivedBare || narrow || !root) return;
    const abort = new AbortController();
    void noteToResume(userID, abort.signal, queryClient)
      .then((last) => {
        // Something chosen meanwhile wins over the guess.
        if (!last || router.state.location.pathname !== '/notes' || router.state.location.searchStr)
          return;
        void navigate({
          to: '/notes/$noteId',
          params: { noteId: last.note },
          search: { in: last.in },
          replace: true,
        });
      })
      .catch(() => {
        /* Stay on the list. */
      });
    return () => abort.abort();
  }, [
    coldResumeSeq,
    foldersQuery.isSuccess,
    narrowReady,
    arrivedBare,
    narrow,
    root,
    userID,
    queryClient,
    router,
    navigate,
  ]);

  function openNote(id: string, replace = false) {
    return navigate({
      to: '/notes/$noteId',
      params: { noteId: id },
      search: { in: search.in },
      replace,
    });
  }

  /** The list's copy of a note, which knows whether it is pinned. */
  function listed(id: string) {
    for (const [, data] of queryClient.getQueriesData<{ pages: { items?: ListedNote[] }[] }>({
      queryKey: ['notes', userID, 'list'],
    })) {
      const found = data?.pages.flatMap((page) => page.items ?? []).find((note) => note.id === id);
      if (found) return found;
    }
    return undefined;
  }

  function isSearchNotePinned(id: string): boolean | undefined {
    return resolveSearchHitPinned({
      noteID: id,
      cachedNote: listed(id),
      pinnedIDs: pinnedSearchIDs,
      pinnedReady: pinnedSearchReady,
      override: searchPinOverrides[id],
    });
  }

  async function toggleSearchHitPin(hit: NoteSearchHit): Promise<boolean> {
    const currentlyPinned = isSearchNotePinned(hit.id);
    if (currentlyPinned === undefined) return false;
    const nextPinned = !currentlyPinned;
    setSearchPinOverrides((prev) => ({ ...prev, [hit.id]: nextPinned }));
    const fallbackFullNote: ListedNote = {
      id: hit.id,
      name: hit.path.slice(hit.path.lastIndexOf('/') + 1) || `${hit.title}.md`,
      title: hit.title,
      path: hit.path,
      parent_id: hit.note_folder_id,
      pinned: currentlyPinned,
      modified_at: hit.modified_at ?? new Date().toISOString(),
      size_bytes: 0,
    };
    try {
      return await pin.mutateAsync({
        id: hit.id,
        pinned: currentlyPinned,
        title: hit.title,
        fullNote: fallbackFullNote,
      });
    } finally {
      setSearchPinOverrides((prev) => {
        if (!(hit.id in prev)) return prev;
        const next = { ...prev };
        delete next[hit.id];
        return next;
      });
    }
  }

  async function confirmNotesTrashImpact(
    targetNotes: readonly TrashableNote[],
    fromList: boolean,
  ): Promise<'proceed' | 'aborted' | 'confirmed'> {
    const keyAtStart = selectionResetKeyRef.current;
    const outcome = await runTrashImpactPreflight(async () =>
      requireData(
        await apiClient.POST('/api/v1/drive/trash/impact', {
          body: { item_ids: targetNotes.map((note) => note.id) },
        }),
      ),
    );
    if (outcome.kind === 'abort') {
      showToast({ tone: 'error', message: outcome.message });
      await refresh();
      return 'aborted';
    }
    if (outcome.kind === 'confirm') {
      for (const note of targetNotes) deletingIDsRef.current.delete(note.id);
      if (selectionResetKeyRef.current !== keyAtStart) {
        return 'aborted';
      }
      const confirmed = await new Promise<boolean>((resolve) => {
        enqueueNotesTrashWarning({
          notes: targetNotes,
          fromList,
          impact: outcome.impact,
          resolve,
        });
      });
      return confirmed ? 'confirmed' : 'aborted';
    }
    return 'proceed';
  }

  /** `fromList`: the delete came from a list row, so focus moves on to the next row. */
  async function removeNote(note: TrashableNote, fromList: boolean): Promise<boolean> {
    if (!canDelete || deletingIDsRef.current.has(note.id)) return false;
    deletingIDsRef.current.add(note.id);
    let confirmedDialog = false;
    try {
      const preflight = await confirmNotesTrashImpact([note], fromList);
      if (preflight === 'aborted') return false;
      confirmedDialog = preflight === 'confirmed';
      if (confirmedDialog) {
        // confirm handler already runs commitTrashNote; prevent double-delete.
        return true;
      }
      return await trashNote(note, fromList);
    } finally {
      if (!confirmedDialog) {
        deletingIDsRef.current.delete(note.id);
      }
    }
  }

  async function commitTrashNotes(
    targetNotes: readonly TrashableNote[],
    fromList: boolean,
  ): Promise<boolean> {
    if (targetNotes.length === 0) return false;
    if (targetNotes.length === 1) {
      const single = targetNotes[0]!;
      if (deletingIDsRef.current.has(single.id)) return false;
      deletingIDsRef.current.add(single.id);
      try {
        return await trashNote(single, fromList);
      } finally {
        deletingIDsRef.current.delete(single.id);
      }
    }
    const pendingNotes = targetNotes.filter((note) => !deletingIDsRef.current.has(note.id));
    if (pendingNotes.length === 0) return false;
    for (const note of pendingNotes) deletingIDsRef.current.add(note.id);
    let handedOff = false;
    try {
      const {
        noteID: currentNoteID,
        searching: isSearching,
        orderedNotes: currentNotes,
        search: currentSearch,
      } = trashContextRef.current;
      const targetIDs = new Set(pendingNotes.map((note) => note.id));
      const includesOpen = Boolean(currentNoteID && targetIDs.has(currentNoteID));
      const next = isSearching ? undefined : resolveNeighborNoteID(currentNotes, targetIDs);
      fresh.current = fresh.current.filter((made) => !targetIDs.has(made.id));
      if (includesOpen) {
        if (editor.current && !(await editor.current.flush())) {
          showToast({ message: 'Finish saving the note before deleting it.', tone: 'error' });
          return false;
        }
        await (next
          ? navigate({
              to: '/notes/$noteId',
              params: { noteId: next },
              search: { in: currentSearch.in },
              replace: true,
            })
          : navigate({ to: '/notes', search: currentSearch, replace: true }));
        if (currentNoteID && router.state.location.pathname.endsWith('/' + currentNoteID))
          return false;
      }

      const enriched = pendingNotes.map((note) => {
        const fromCache = listed(note.id);
        return {
          id: note.id,
          title: note.title,
          parent_id: note.parent_id ?? fromCache?.parent_id ?? undefined,
          pinned: note.pinned ?? fromCache?.pinned ?? false,
          path: note.path ?? fromCache?.path,
        };
      });
      selection.clear();
      if (fromList && next) setRowFocus(next);
      const reopenID = includesOpen ? currentNoteID : undefined;
      const snapshot = enriched.map((note) => ({ id: note.id, title: note.title }));
      handedOff = true;
      return await executeOptimisticNotesTrash(queryClient, userID, {
        notes: enriched,
        toastID: notesTrashToast,
        onConfirmed: () => {
          for (const id of targetIDs) sharedNoteSessionRegistry.evict(userID, id);
          void queryClient.invalidateQueries({ queryKey: ['shares', userID] });
        },
        onUndo: () => void restoreNotes(snapshot, reopenID),
        onRefresh: refresh,
      }).finally(() => {
        for (const id of targetIDs) deletingIDsRef.current.delete(id);
      });
    } finally {
      if (!handedOff) {
        for (const note of pendingNotes) deletingIDsRef.current.delete(note.id);
      }
    }
  }

  /** Deletes one or more notes; a single note reuses the single-note path and toasts. */
  async function removeNotes(
    targetNotes: readonly TrashableNote[],
    fromList: boolean,
  ): Promise<boolean> {
    if (!canDelete || targetNotes.length === 0) return false;
    if (targetNotes.length === 1) {
      return await removeNote(targetNotes[0]!, fromList);
    }
    const pendingNotes = targetNotes.filter((note) => !deletingIDsRef.current.has(note.id));
    if (pendingNotes.length === 0) return false;
    for (const note of pendingNotes) deletingIDsRef.current.add(note.id);
    let confirmedDialog = false;
    try {
      const preflight = await confirmNotesTrashImpact(pendingNotes, fromList);
      if (preflight === 'aborted') return false;
      confirmedDialog = preflight === 'confirmed';
      if (confirmedDialog) return true;
    } finally {
      if (!confirmedDialog) {
        for (const note of pendingNotes) deletingIDsRef.current.delete(note.id);
      }
    }
    return await commitTrashNotes(pendingNotes, fromList);
  }

  async function restoreNotes(
    targetNotes: readonly { id: string; title: string }[],
    reopenID?: string,
  ) {
    const typing = document.activeElement?.closest('[data-testid="note-editor-pane"]') != null;
    let queued = false;
    try {
      for (const note of targetNotes) {
        const result = requireData(
          await apiClient.POST('/api/v1/drive/trash/{id}/restore', {
            params: { path: { id: note.id } },
          }),
        );
        if ('job_id' in result) queued = true;
      }
    } catch (reason) {
      showToast({
        message: 'Could not restore the selected notes.',
        detail: reason instanceof APIError ? reason.message : undefined,
        tone: 'error',
      });
      return;
    }
    if (queued) {
      showToast({ message: 'Restore queued in Activity & Uploads.' });
      return;
    }
    await refresh();
    if (reopenID) void openNote(reopenID);
    if (!typing && targetNotes[0]) setRowFocus(targetNotes[0].id);
  }

  async function trashNote(note: TrashableNote, fromList: boolean): Promise<boolean> {
    const {
      noteID: currentNoteID,
      searching: isSearching,
      orderedNotes: currentNotes,
      search: currentSearch,
    } = trashContextRef.current;
    const open = note.id === currentNoteID;
    // Search results are not the folder list, so a deleted result has no neighbour to open.
    const next = isSearching ? undefined : resolveNeighborNoteID(currentNotes, new Set([note.id]));
    // Deleting it here is the user's own call, with its own Undo; the
    // empty-note clean-up stays out of the way.
    fresh.current = fresh.current.filter((made) => made.id !== note.id);
    if (open) {
      if (editor.current && !(await editor.current.flush())) {
        showToast({ message: 'Finish saving the note before deleting it.', tone: 'error' });
        return false;
      }
      // Leave the note before it goes, through the usual unsaved-edits check,
      // so nothing can be typed into it once it is in Trash.
      await (next
        ? navigate({
            to: '/notes/$noteId',
            params: { noteId: next },
            search: { in: currentSearch.in },
            replace: true,
          })
        : navigate({ to: '/notes', search: currentSearch, replace: true }));
      if (router.state.location.pathname.endsWith('/' + note.id)) return false;
    }

    const fromCache = listed(note.id);
    const enriched = {
      id: note.id,
      title: note.title,
      parent_id: note.parent_id ?? fromCache?.parent_id ?? undefined,
      pinned: note.pinned ?? fromCache?.pinned ?? false,
      path: note.path ?? fromCache?.path,
    };
    if (fromList && next) setRowFocus(next);
    return await executeOptimisticNotesTrash(queryClient, userID, {
      notes: [enriched],
      toastID: notesTrashToast,
      onConfirmed: () => {
        sharedNoteSessionRegistry.evict(userID, note.id);
        void queryClient.invalidateQueries({ queryKey: ['shares', userID] });
      },
      onUndo: () => void restoreNote(note, open),
      onRefresh: refresh,
    });
  }

  async function removeFolder(folder: NoteFolder) {
    // The list may be showing the folder, or a folder inside it. Leave it
    // first, through the usual unsaved-edits check, so nothing is typed into
    // a note that is going to Trash with it.
    // The open note may be in it too, while the list shows something else.
    const holdsOpenNote =
      Boolean(noteID) &&
      openedNote?.id === noteID &&
      openedNote?.path.startsWith(folder.path + '/');
    const showing = selectedID === folder.id || ancestors.has(folder.id) || holdsOpenNote;
    if (showing) {
      if (editor.current && !(await editor.current.flush())) {
        showToast({ message: 'Finish saving the note before deleting its folder.', tone: 'error' });
        return;
      }
      await navigate({ to: '/notes', search: { in: root?.id } });
      if (router.state.location.pathname !== '/notes') return;
    }
    void executeOptimisticNoteFolderTrash(queryClient, userID, {
      folder,
      toastID: notesTrashToast,
      onConfirmed: () => {
        sharedNoteSessionRegistry.evictMatching(userID, (entry) => {
          const docPath = entry.session.getSnapshot().doc?.path;
          return !docPath || docPath === folder.path || docPath.startsWith(`${folder.path}/`);
        });
      },
      onUndo: () => void restoreFolder(folder),
      onRefresh: refresh,
    });
  }

  async function restoreFolder(folder: NoteFolder) {
    try {
      const result = requireData(
        await apiClient.POST('/api/v1/drive/trash/{id}/restore', {
          params: { path: { id: folder.id } },
        }),
      );
      if ('job_id' in result) showToast({ message: 'Restore queued in Activity & Uploads.' });
    } catch (reason) {
      showToast({
        message: `Could not restore “${folder.name}”.`,
        detail: reason instanceof APIError ? reason.message : undefined,
        tone: 'error',
      });
      return;
    }
    await refresh();
  }

  async function restoreNote(note: { id: string; title: string }, reopen: boolean) {
    // Focus goes to the restored row, unless the user has moved on to typing in a note.
    const typing = document.activeElement?.closest('[data-testid="note-editor-pane"]') != null;
    try {
      const result = requireData(
        await apiClient.POST('/api/v1/drive/trash/{id}/restore', {
          params: { path: { id: note.id } },
        }),
      );
      if ('job_id' in result) {
        showToast({ message: 'Restore queued in Activity & Uploads.' });
        return;
      }
    } catch (reason) {
      showToast({
        message: `Could not restore “${note.title}”.`,
        detail: reason instanceof APIError ? reason.message : undefined,
        tone: 'error',
      });
      return;
    }
    await refresh();
    if (reopen) void openNote(note.id);
    if (!typing) setRowFocus(note.id);
  }

  const duplicate = useMutation({
    mutationFn: async (id: string) => {
      if (id === noteID && editor.current && !(await editor.current.flush()))
        throw new Error('Finish saving the note before duplicating it.');
      const source = await getNoteRequest(id);
      return createNoteRequest({
        parentID: source.parent_id,
        name: toMarkdownFilename(`${source.title} copy`),
        content: source.content,
        autoNumber: true,
        idempotencyKey: newIdempotencyKey(),
      });
    },
    onSuccess: (created) => {
      void refresh();
      void openNote(created.id);
    },
  });

  function menuFor(
    note: { id: string; name: string; title: string; parent_id?: string | null },
    pinned: boolean,
    fromList: boolean,
  ): NoteMenuActions {
    const open = note.id === noteID;
    return {
      pinned,
      pin: () =>
        pin.mutate({
          id: note.id,
          pinned,
          title: note.title,
          focusNext: fromList && pinned ? nextPinnedFocusAfterUnpin(new Set([note.id])) : undefined,
        }),
      rename: canDelete
        ? () => {
            if (open && editor.current) editor.current.focusTitle();
            else {
              setFocusTitleID(note.id);
              void openNote(note.id);
            }
          }
        : undefined,
      duplicate: canWrite ? () => duplicate.mutate(note.id) : undefined,
      move: canDelete
        ? () => {
            if (open && editor.current) editor.current.openMove();
            else {
              const item = listed(note.id);
              if (item) setMoving([item]);
            }
          }
        : undefined,
      share: canShareNote({ sharingEnabled, deleted: deletedView })
        ? () => setSharing(noteToShareableItem(note))
        : undefined,
      showInDrive: () =>
        void navigate({
          to: '/drive',
          search: { folder: note.parent_id || undefined, select: note.id },
        }),
      addToNewTask: fromList
        ? () => noteTasks.startNewTask({ kind: 'note', id: note.id, title: note.title })
        : undefined,
      addToExistingTask: fromList
        ? () => noteTasks.openExistingPicker({ kind: 'note', id: note.id, title: note.title })
        : undefined,
      remove: canDelete ? () => void removeNote(note, fromList) : undefined,
    };
  }

  function batchMenuFor(selected: readonly ListedNote[]): NoteMenuActions {
    const allPinned = selected.length > 0 && selected.every((note) => note.pinned);
    return {
      pinned: allPinned,
      pin: () =>
        batchPin.mutate({
          notes: selected,
          pinned: !allPinned,
          focusNext: allPinned
            ? nextPinnedFocusAfterUnpin(new Set(selected.map((note) => note.id)))
            : undefined,
        }),
      move: canDelete ? () => setMoving([...selected]) : undefined,
      remove: canDelete ? () => void removeNotes(selected, true) : undefined,
    };
  }

  const revealNote = useCallback((note: NoteDocument) => {
    if (note.parent_id) setOpenedNote({ id: note.id, parent: note.parent_id, path: note.path });
  }, []);

  function canDropDraggedOn(folder: NoteFolder, targetAncestors: readonly string[]): boolean {
    const payload = dragged.current;
    if (!payload || !canDelete || dropMove.isPending) return false;
    if (payload.kind === 'notes') {
      return canTransferTo(payload.items, folder.id, targetAncestors, 'move');
    }
    return canTransferTo(
      [
        {
          id: payload.folder.id,
          kind: 'folder',
          path: payload.folder.path,
          parent_id: payload.folder.parent_id,
        },
      ],
      folder.id,
      targetAncestors,
      'move',
    );
  }

  function clearDrag() {
    dragged.current = null;
    setDropTargetID(undefined);
  }

  const clearOpenFolder = useCallback((id: string) => {
    setOpenFolders((previous) => {
      if (!(id in previous)) return previous;
      const next = { ...previous };
      delete next[id];
      return next;
    });
  }, []);

  // Reveal ancestors when navigating into a nested folder via URL, reload, or opening a note,
  // and keep them expanded so double-clicking an ancestor cleanly collapses it.
  const ancestorKey = useMemo(() => [...ancestors].join('/'), [ancestors]);
  useEffect(() => {
    if (!selectedID || !ancestorKey) return;
    setOpenFolders((previous) => {
      let changed = false;
      const next = { ...previous };
      for (const id of ancestors) {
        if (next[id] !== true) {
          next[id] = true;
          changed = true;
        }
      }
      return changed ? next : previous;
    });
  }, [selectedID, ancestorKey, ancestors]);

  async function renameFolder(folder: NoteFolder, name: string) {
    void executeOptimisticNoteFolderRename(queryClient, userID, {
      folder,
      nextName: name,
      onRefresh: refresh,
    });
  }

  const folderNav: FolderNavigation = {
    userID,
    selectedID: selectedFolder?.id,
    ancestors,
    open: openFolders,
    counts,
    canDrag: canDelete && !phone,
    dropTargetID,
    compact: phone,
    select: (folder) => {
      showView(folder.id);
    },
    toggle: (folder, expanded) =>
      setOpenFolders((previous) => ({ ...previous, [folder.id]: expanded })),
    clearOpen: clearOpenFolder,
    startFolderDrag: (event, folder, top) => {
      if (!canDelete || dropMove.isPending || top || folder.path === 'Notes') {
        event.preventDefault();
        return;
      }
      dragged.current = { kind: 'folder', folder };
      event.dataTransfer.effectAllowed = 'move';
      event.dataTransfer.setData('text/plain', folder.name);
    },
    endDrag: clearDrag,
    dragOver: (event, folder, targetAncestors) => {
      if (!canDropDraggedOn(folder, targetAncestors)) {
        if (dropTargetID === folder.id) setDropTargetID(undefined);
        return;
      }
      event.preventDefault();
      event.dataTransfer.dropEffect = 'move';
      if (dropTargetID !== folder.id) setDropTargetID(folder.id);
    },
    dragLeave: (event, folder) => {
      if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
      if (dropTargetID === folder.id) setDropTargetID(undefined);
    },
    newNote: canWrite
      ? (folder) => {
          closePickerForAction(true);
          if (!createNote.isPending && !indexing) {
            createNote.mutate({ parentID: folder.id, inFolderID: folder.id });
          }
        }
      : undefined,
    newSubfolder: canWrite
      ? (folder) => {
          closePickerForAction(true);
          if (!indexing) {
            setNewFolderSeed('');
            setNewFolderDialog({ parent: folder, title: 'New subfolder' });
          }
        }
      : undefined,
    rename: canDelete ? renameFolder : undefined,
    openRenameDialog:
      canDelete && narrow && !phone
        ? (folder) => {
            closePickerForAction(true);
            setRenamingFolder(folder);
          }
        : undefined,
    move: canDelete
      ? (folder) => {
          closePickerForAction(true);
          setMovingFolder(folder);
        }
      : undefined,
    showInDrive: (folder) => {
      closePickerForAction(true);
      void navigate({ to: '/drive', search: { folder: folder.id } });
    },
    remove: canDelete
      ? (folder) => {
          closePickerForAction(false);
          void removeFolder(folder);
        }
      : undefined,
    drop: (event, folder, targetAncestors) => {
      const payload = dragged.current;
      if (!payload || !canDropDraggedOn(folder, targetAncestors)) {
        clearDrag();
        return;
      }
      event.preventDefault();
      clearDrag();
      if (payload.kind === 'notes') {
        dropMove.mutate({ kind: 'notes', notes: payload.items, folder });
      } else {
        dropMove.mutate({ kind: 'folder', source: payload.folder, folder });
      }
    },
  };

  const status = (
    <>
      {readOnly && (
        <p role="status" className="notes-pane-note">
          This Workspace is read-only.
        </p>
      )}
      {formerFolders.length > 0 && (
        <section className="notes-pane-note">
          <p>Move these folders into Notes through Drive to include them here.</p>
          <ul>
            {formerFolders.map((path) => (
              <li key={path}>
                <bdi>{path}</bdi>
              </li>
            ))}
          </ul>
        </section>
      )}
      {foldersQuery.data?.unavailable && (
        <p role="status" className="notes-pane-note">
          {foldersQuery.data.unavailable}
        </p>
      )}
      {indexing && (
        <p className="drive-tree-status" role="status">
          Indexing notes…
        </p>
      )}
      {foldersQuery.isPending && <p className="drive-tree-status">Loading Note Folders…</p>}
      {foldersQuery.isError && !indexing && (
        <button
          type="button"
          className="secondary-button"
          onClick={() => void foldersQuery.refetch()}
        >
          Retry loading Note Folders
        </button>
      )}
    </>
  );

  // The phone's folders screen is a list of places to go, so none shows as chosen.
  const folderPane = (
    <NotesFolderPane
      folders={folders}
      nav={foldersScreen || scratchpadView ? { ...folderNav, selectedID: undefined } : folderNav}
      allSelected={view.kind === 'all' && !deletedView && !scratchpadView && !foldersScreen}
      totalCount={totalCount}
      onAll={() => showView('all')}
      recentSelected={view.kind === 'recent' && !deletedView && !scratchpadView && !foldersScreen}
      onRecent={() => showView('recent')}
      pinnedSelected={view.kind === 'pinned' && !deletedView && !scratchpadView && !foldersScreen}
      pinnedCount={pinnedCount}
      onPinned={() => showView('pinned')}
      scratchpadSelected={scratchpadView && !foldersScreen}
      onScratchpad={openScratchpad}
      deletedSelected={deletedView && !foldersScreen}
      onDeleted={root ? () => showView('deleted') : undefined}
      newFolderParent={canWrite ? folderParent : undefined}
      onFolderCreated={(folder) => {
        void refresh();
        if (folderParent) setOpenFolders((previous) => ({ ...previous, [folderParent.id]: true }));
        showView(folder.id);
      }}
      tags={
        root && (
          <TagBrowser
            userID={userID}
            selected={search.tags ?? []}
            onToggle={(tag) =>
              updateSearch({ ...search, tags: toggleNoteSearchTag(search.tags, tag) })
            }
          />
        )
      }
      status={status}
    />
  );

  // While searching, the list shows results, not the selected folder's notes.
  const title = deletedView
    ? 'Trash'
    : searching
      ? 'Search'
      : view.kind === 'all'
        ? 'All notes'
        : view.kind === 'recent'
          ? 'Recent'
          : view.kind === 'pinned'
            ? 'Pinned'
            : view.folder.name;
  const count =
    view.kind === 'all' || view.kind === 'recent'
      ? totalCount
      : view.kind === 'pinned'
        ? pinnedCount
        : (counts.get(view.folder.id) ?? 0);
  const error = createNote.error ?? duplicate.error ?? prefs.error;
  const allSelectedPinned =
    selection.selectedItems.length > 0 && selection.selectedItems.every((note) => note.pinned);
  const settingsFooter = (
    <SidebarSettingsLink to="/settings/notes" label="Notes settings" testID="notes-settings-link" />
  );
  const listPane = (
    <section
      className="notes-list-pane"
      aria-labelledby="notes-list-heading"
      data-testid="notes-list-pane"
    >
      <PillarBar className="notes-list-header">
        <PillarBarLead hideOnPhone />
        {phone ? (
          <>
            <button type="button" className="notes-phone-back" onClick={showFolders}>
              <ChevronLeft size={16} strokeWidth={1.5} aria-hidden="true" />
              <span>Folders</span>
            </button>
            <h2 id="notes-list-heading" className="notes-list-heading">
              <bdi>{title}</bdi>
            </h2>
          </>
        ) : narrow ? (
          <Popover
            label="Note folders"
            side="bottom"
            align="start"
            open={pickerOpen}
            onOpenChange={(next, reason, event) => {
              if (!next && reason === 'outside-press') {
                const target = event?.target;
                const el =
                  target instanceof Element
                    ? target
                    : target instanceof Node
                      ? target.parentElement
                      : null;
                if (el?.closest('.menu-popup, [role="menu"]')) return;
              }
              if (next) popoverSuppressFinalFocusRef.current = false;
              setPickerOpen(next);
            }}
            finalFocus={() => {
              if (popoverSuppressFinalFocusRef.current) {
                popoverSuppressFinalFocusRef.current = false;
                return false;
              }
              if (document.querySelector('dialog[open], [role="dialog"], [role="alertdialog"]')) {
                return false;
              }
              return true;
            }}
            className="notes-folder-picker"
            testID="notes-folder-picker"
            trigger={
              <button
                type="button"
                className="notes-list-picker"
                aria-label={`Folders: ${title || 'Notes'}`}
              >
                <span id="notes-list-heading">
                  <bdi>{title}</bdi>
                </span>
                <ChevronDown size={14} strokeWidth={1.75} aria-hidden="true" />
              </button>
            }
          >
            {folderPane}
            <div className="sidebar-settings-footer">{settingsFooter}</div>
          </Popover>
        ) : (
          <h2 id="notes-list-heading" className="notes-list-heading">
            <bdi>{title}</bdi>
          </h2>
        )}
        {/* Zero shows as no count, as in the folders pane. */}
        {!deletedView && !searching && count > 0 && (
          <span className="notes-list-count" aria-label={count === 1 ? '1 note' : `${count} notes`}>
            {count}
          </span>
        )}
        <div className="notes-list-actions">
          {canWrite && prefs.templatesFolderID && createParent && (
            <IconButton
              icon={LayoutTemplate}
              label="New from template"
              onClick={() => setTemplateParent(createParent.id)}
            />
          )}
          {!deletedView && <NotesViewMenu prefs={prefs} showSort={view.kind !== 'recent'} />}
        </div>
      </PillarBar>
      {error && (
        <p className="drive-error" role="alert">
          {error instanceof APIError
            ? error.message
            : error.message || 'The Notes change could not be saved.'}
        </p>
      )}
      {searching && (
        <NoteSearchResultList
          userID={userID}
          params={search}
          folder={insideNotes ? selectedFolder : undefined}
          noteID={noteID}
          canDelete={canDelete}
          isPinned={isSearchNotePinned}
          onPin={toggleSearchHitPin}
          onTrash={(hit) => removeNote(hit, true)}
          onChange={updateSearch}
          onClear={clearSearch}
          onSort={(sort) => updateSearch({ ...search, sort }, true)}
        />
      )}
      {root && deletedView && (
        <div className="notes-list-nav" data-testid="notes-deleted-pane">
          <RecentlyDeletedList
            userID={userID}
            notesPath={root.path}
            canDelete={canDelete}
            onRestored={(id) =>
              void navigate({ to: '/notes/$noteId', params: { noteId: id }, search: {} })
            }
          />
        </div>
      )}
      {root && !deletedView && !searching && selection.bulkActive && (
        <div
          className="notes-bulk-bar"
          role="toolbar"
          aria-label="Selected notes"
          data-testid="notes-bulk-bar"
        >
          <SelectionCount
            count={selection.count}
            touchMode={selection.touchMode}
            onDone={selection.exitTouchMode}
          />
          <div className="notes-bulk-actions">
            <IconButton
              icon={Pin}
              label={allSelectedPinned ? 'Unpin' : 'Pin'}
              onClick={() =>
                batchPin.mutate({
                  notes: selection.selectedItems,
                  pinned: !allSelectedPinned,
                  focusNext: allSelectedPinned
                    ? nextPinnedFocusAfterUnpin(
                        new Set(selection.selectedItems.map((note) => note.id)),
                      )
                    : undefined,
                })
              }
            />
            {canDelete && (
              <IconButton
                icon={FolderInput}
                label="Move…"
                onClick={() => setMoving([...selection.selectedItems])}
              />
            )}
            {canDelete && (
              <IconButton
                icon={Trash2}
                label="Move to Trash"
                shortcut={shortcutBinding('notes.trash', noteShortcuts)}
                className="notes-bulk-delete"
                onClick={() => void removeNotes(selection.selectedItems, true)}
              />
            )}
            {!selection.touchMode && (
              <IconButton icon={X} label="Clear selection" onClick={selection.clear} />
            )}
          </div>
        </div>
      )}
      {root && !deletedView && (
        <nav
          ref={listNav}
          className="notes-list-nav"
          aria-label="Notes list"
          hidden={searching}
          onScroll={(event) => {
            if (!searching) listScroll.current = event.currentTarget.scrollTop;
          }}
        >
          <NoteRows
            notes={orderedNotes}
            pinned={pinnedNotes}
            others={otherNotes}
            isPending={notesQuery.isPending}
            isError={notesQuery.isError}
            error={notesQuery.error}
            hasData={Boolean(notesQuery.data)}
            list={notesQuery}
            pageCount={notesQuery.data?.pages.length ?? 0}
            refetch={() => void notesQuery.refetch()}
            selection={selection}
            view={view}
            comfortable={prefs.layout === 'comfortable'}
            phone={phone}
            searching={searching}
            activeNoteID={noteID}
            scrollContainerRef={listNav}
            handleRef={noteListHandleRef}
            canDrag={canDelete && !phone}
            canDelete={canDelete}
            linkIn={linkIn}
            pin={(note) =>
              pin.mutateAsync({
                id: note.id,
                pinned: note.pinned,
                title: note.title,
                focusNext: note.pinned ? nextPinnedFocusAfterUnpin(new Set([note.id])) : undefined,
              })
            }
            onTrash={(note) => removeNote(note, true)}
            pinPending={false}
            swipeResetScope={selectionResetKey}
            startDrag={(event, note) => {
              if (!canDelete || dropMove.isPending) {
                event.preventDefault();
                return;
              }
              const items =
                selection.isSelected(note.id) && selection.selectedItems.length > 1
                  ? [...selection.selectedItems]
                  : [note];
              dragged.current = { kind: 'notes', items };
              event.dataTransfer.effectAllowed = 'move';
              event.dataTransfer.setData(
                'text/plain',
                items.length === 1 ? items[0]!.title : `${items.length} notes`,
              );
            }}
            endDrag={clearDrag}
            actions={(note) => menuFor(note, note.pinned, true)}
            batchActions={batchMenuFor}
            focusID={rowFocus}
            onFocused={() => setRowFocus(undefined)}
          />
        </nav>
      )}
    </section>
  );

  const empty = foldersQuery.isSuccess && !root;
  const noNotes = Boolean(root) && foldersQuery.isSuccess && totalCount === 0;
  return (
    <PillarLayout
      pillar={notesPillar}
      barLayout="panes"
      sidebar={narrow ? undefined : folderPane}
      sidebarFooter={narrow ? undefined : settingsFooter}
    >
      <SplitPane
        className="notes-workspace"
        testID="notes-split"
        orientation="vertical"
        storageKey="outpost.notes.split"
        minPrimaryRem={15}
        minSecondaryRem={22}
        defaultSize="20rem"
        separatorLabel="Resize notes list"
        dataAttributes={{
          'data-note-open': noteID || scratchpadView ? true : undefined,
          'data-phone-screen': phoneScreen,
        }}
        primary={
          foldersScreen ? (
            <section className="notes-phone-folders" aria-labelledby="notes-folders-heading">
              <PillarBar className="notes-list-header">
                <h2 id="notes-folders-heading" className="notes-list-heading">
                  Notes
                </h2>
              </PillarBar>
              {folderPane}
              <div className="sidebar-settings-footer notes-phone-settings-footer">
                {settingsFooter}
              </div>
            </section>
          ) : (
            listPane
          )
        }
        secondary={
          noteID ? (
            <NoteEditorPane
              key={noteID}
              userID={userID}
              itemID={noteID}
              surface="notes"
              onOpen={revealNote}
              highlight={search.q}
              onFilterTag={(tag) =>
                updateSearch({ ...search, tags: toggleNoteSearchTag(search.tags, tag) })
              }
              back={
                phone
                  ? {
                      label: deletedView ? 'Trash' : searching ? 'Search' : title || 'Notes',
                      onBack: backToList,
                    }
                  : undefined
              }
              autoFocusTitle={focusTitleID === noteID}
              onTitleFocused={() => setFocusTitleID(null)}
              handleRef={editor}
              menu={(doc) => menuFor(doc, listed(doc.id)?.pinned ?? false, false)}
            />
          ) : scratchpadView ? (
            <NotesScratchpadPane
              userID={userID}
              back={phone ? { label: title || 'Notes', onBack: backToList } : undefined}
              onFilterTag={(tag) =>
                updateSearch({ ...search, tags: toggleNoteSearchTag(search.tags, tag) })
              }
            />
          ) : (
            <section className="work-surface notes-empty-surface" aria-label="Notes">
              <PillarBar className="notes-empty-bar" aria-hidden="true" />
              <div className="pillar-surface notes-empty-body">
                {deletedView && root ? (
                  <EmptyState
                    icon={Trash2}
                    message="No note open"
                    detail="Restore a note to open it again."
                  />
                ) : pinnedView && root && pinnedCount === 0 ? (
                  <EmptyState
                    icon={Pin}
                    message="No pinned notes"
                    detail="Pin a note to keep it handy here."
                  />
                ) : noNotes ? (
                  <EmptyState
                    icon={SquarePen}
                    message="No notes yet"
                    detail="Write the first one."
                    action={
                      canWrite &&
                      createParent && (
                        <button
                          type="button"
                          className="primary-button"
                          disabled={createNote.isPending}
                          onClick={() => createNote.mutate({ parentID: createParent.id })}
                        >
                          New note
                        </button>
                      )
                    }
                  />
                ) : (
                  <EmptyState
                    icon={BookOpen}
                    message={empty ? 'Workspace Notes folder unavailable' : 'Select a note'}
                    detail={empty ? 'Open standalone Markdown in Drive.' : undefined}
                  />
                )}
              </div>
            </section>
          )
        }
      />
      {newFolderDialog && (
        <NotesNewFolderDialog
          parent={newFolderDialog.parent}
          title={newFolderDialog.title}
          initialName={newFolderSeed}
          close={() => {
            setNewFolderDialog(undefined);
            setNewFolderSeed('');
          }}
          onCreated={(created) => {
            const parentID = newFolderDialog.parent.id;
            setNewFolderDialog(undefined);
            setNewFolderSeed('');
            void refresh();
            setOpenFolders((previous) => ({ ...previous, [parentID]: true }));
            showView(created.id);
          }}
        />
      )}
      {renamingFolder && (
        <NotesRenameFolderDialog
          folder={renamingFolder}
          rename={renameFolder}
          close={() => setRenamingFolder(undefined)}
        />
      )}
      {templateParent && prefs.templatesFolderID && (
        <NoteTemplateDialog
          userID={userID}
          folderID={prefs.templatesFolderID}
          close={() => setTemplateParent(undefined)}
          action={{
            kind: 'create',
            parentID: templateParent,
            onCreate: (note) => {
              void refresh();
              void navigate({
                to: '/notes/$noteId',
                params: { noteId: note.id },
                search: { in: search.in },
              });
            },
          }}
        />
      )}
      {moving && moving.length > 0 && (
        <NoteMoveDialog
          userID={userID}
          notes={moving}
          close={() => setMoving(undefined)}
          move={async (destination, destinationName) => {
            if (
              moving.some((item) => item.id === noteID) &&
              editor.current &&
              !(await editor.current.flush())
            ) {
              throw new Error('Finish saving the note before moving it.');
            }
            const enriched = moving.map((item) => {
              const cached = listed(item.id);
              return cached ? { ...cached, ...item } : item;
            });
            await moveNotesWithUndo({
              notes: enriched,
              destination,
              destinationName,
              queryClient,
              userID,
              after: refresh,
            });
            selection.clear();
          }}
        />
      )}
      {movingFolder && (
        <NoteMoveDialog
          userID={userID}
          folder={movingFolder}
          close={() => setMovingFolder(undefined)}
          move={async (destination, destinationName) => {
            const holdsOpenNote =
              Boolean(noteID) &&
              openedNote?.id === noteID &&
              Boolean(openedNote?.path.startsWith(movingFolder.path + '/'));
            if (holdsOpenNote && editor.current && !(await editor.current.flush())) {
              throw new Error('Finish saving the note before moving its folder.');
            }
            await moveFolderWithUndo({
              folder: movingFolder,
              destination,
              destinationName,
              queryClient,
              userID,
              after: refresh,
            });
            if (destination) setOpenFolders((previous) => ({ ...previous, [destination]: true }));
          }}
        />
      )}
      {!deletedView && sharing && (
        <DriveShareDialog userID={userID} item={sharing} close={() => setSharing(undefined)} />
      )}
      {trashWarning && (
        <TrashRevokeWarningDialog
          items={trashWarning.notes.map((note) => ({ id: note.id, name: note.title }))}
          impact={trashWarning.impact}
          busy={false}
          close={() => {
            shiftNotesTrashWarning(true);
          }}
          confirm={() => {
            const head = shiftNotesTrashWarning(false);
            if (!head) return;
            void commitTrashNotes(head.notes, head.fromList).then((ok) => head.resolve?.(ok));
          }}
        />
      )}
    </PillarLayout>
  );
}

function NotesNewFolderDialog({
  parent,
  title = 'New folder',
  initialName = '',
  close,
  onCreated,
}: {
  parent: NoteFolder;
  title?: string;
  initialName?: string;
  close: () => void;
  onCreated: (folder: NoteFolder) => void;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const fieldID = useId();
  const [name, setName] = useState(initialName);
  const create = useMutation({
    mutationFn: async (value: string) =>
      requireData(
        await apiClient.POST('/api/v1/drive/items/folders', {
          body: { name: value, parent_id: parent.id },
        }),
      ),
    onSuccess: (item) => {
      onCreated({ id: item.id, name: item.name, path: item.path });
    },
  });

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const trimmed = name.trim();
    if (trimmed && !create.isPending) create.mutate(trimmed);
  }

  return (
    <Dialog
      title={title}
      testID="notes-new-folder-dialog"
      variant="account"
      dirty={create.isPending ? true : undefined}
      initialFocus={inputRef}
      close={() => {
        if (create.isPending) return false;
        close();
      }}
    >
      <form className="account-form" onSubmit={submit}>
        <p className="notes-move-what">
          In <bdi>{parent.name}</bdi>
        </p>
        <div className="account-field">
          <label htmlFor={fieldID}>Name</label>
          <input
            id={fieldID}
            ref={inputRef}
            required
            maxLength={255}
            autoComplete="off"
            value={name}
            disabled={create.isPending}
            onChange={(event) => {
              setName(event.currentTarget.value);
              if (create.isError) create.reset();
            }}
          />
        </div>
        {create.isError && (
          <p role="alert">
            {create.error instanceof APIError
              ? create.error.message
              : 'Could not create the folder.'}
          </p>
        )}
        <div className="account-actions">
          <button
            type="button"
            className="secondary-button"
            disabled={create.isPending}
            onClick={close}
          >
            Cancel
          </button>
          <button type="submit" className="primary-button" disabled={create.isPending}>
            Create folder
          </button>
        </div>
      </form>
    </Dialog>
  );
}

function NotesRenameFolderDialog({
  folder,
  rename,
  close,
}: {
  folder: NoteFolder;
  rename: (folder: NoteFolder, name: string) => Promise<void>;
  close: () => void;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const fieldID = useId();
  const [name, setName] = useState(folder.name);
  const save = useMutation({
    mutationFn: async (value: string) => rename(folder, value),
    onSuccess: () => close(),
  });

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const trimmed = name.trim();
    if (!trimmed || save.isPending) return;
    if (trimmed === folder.name) {
      close();
      return;
    }
    save.mutate(trimmed);
  }

  return (
    <Dialog
      title="Rename folder"
      testID="notes-rename-folder-dialog"
      variant="account"
      dirty={save.isPending ? true : undefined}
      initialFocus={inputRef}
      close={() => {
        if (save.isPending) return false;
        close();
      }}
    >
      <form className="account-form" onSubmit={submit}>
        <div className="account-field">
          <label htmlFor={fieldID}>Name</label>
          <input
            id={fieldID}
            ref={inputRef}
            required
            maxLength={255}
            autoComplete="off"
            value={name}
            disabled={save.isPending}
            onFocus={(event) => event.currentTarget.select()}
            onChange={(event) => {
              setName(event.currentTarget.value);
              if (save.isError) save.reset();
            }}
          />
        </div>
        {save.isError && (
          <p role="alert">
            {save.error instanceof APIError ? save.error.message : 'Could not rename the folder.'}
          </p>
        )}
        <div className="account-actions">
          <button
            type="button"
            className="secondary-button"
            disabled={save.isPending}
            onClick={close}
          >
            Cancel
          </button>
          <button
            type="submit"
            className="primary-button"
            disabled={save.isPending || !name.trim()}
          >
            {save.isPending ? 'Renaming…' : 'Rename'}
          </button>
        </div>
      </form>
    </Dialog>
  );
}
