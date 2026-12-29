import { Link } from '@tanstack/react-router';
import { useVirtualizer, useWindowVirtualizer, type Virtualizer } from '@tanstack/react-virtual';
import { ChevronRight, Ellipsis, Folder, Pin } from 'lucide-react';
import {
  lazy,
  Suspense,
  useEffect,
  useId,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type MutableRefObject,
  type Ref,
  type RefObject,
} from 'react';
import { APIError } from '../api/result';
import type { SelectionController } from '../components/selection';
import { hasVisibleElement } from '../lib/overlay-selectors';
import { useAutoFocus } from '../lib/use-auto-focus';
import { useContainerKeyDown } from '../lib/use-container-key-down';
import {
  buildStickyRangeExtractor,
  DEFAULT_VIRTUAL_INITIAL_RECT,
  safeMeasureElement,
  safeObserveElementRect,
  useActivityVirtualizerMeasure,
  useWindowScrollMargin,
} from '../lib/virtual-list';
import {
  ContextMenu,
  ContextMenuActionList,
  defineContextMenuActions,
} from '../components/ui/context-menu';
import { IconButton, Tip } from '../components/ui/icon-button';
import { ListEnd, type PagedList } from '../components/ui/list-end';
import { Menu, MenuTrigger } from '../components/ui/menu';
import { RelativeTime } from '../components/ui/relative-time';
import { SwipeableListProvider, SwipeableRow } from '../components/ui/swipeable-row';
import { isIndexing, useListing } from '../drive/listing';
import type { ListedNote, NoteFolder } from './api';
import { NoteContextMenu, NoteMenuButton, type NoteMenuActions } from './note-actions';
import { buildNoteRowSwipeActions } from './notes-swipe';
import {
  buildNotesVirtualItems,
  estimateNoteListItemHeight,
  resolveNextNoteID,
  type NoteListHandle,
  type NotesVirtualItem,
  type NotesVirtualModel,
} from './notes-virtual-items';

const NotePreviewText = lazy(() => import('./note-preview'));

/** What the folders pane shows: every note, recent notes, pinned notes, or one folder's own notes. */
export type NotesView =
  | { kind: 'all' }
  | { kind: 'recent' }
  | { kind: 'pinned' }
  | { kind: 'folder'; folder: NoteFolder };

/** A folder node in the Notes sidebar tree, carrying Drive's `has_subfolders` flag when known. */
export interface TreeNoteFolder extends NoteFolder {
  has_subfolders?: boolean;
}

export interface FolderMenuTarget {
  folder: TreeNoteFolder;
  newNote?: () => void;
  newSubfolder?: () => void;
  startRename?: () => void;
  move?: () => void;
  showInDrive?: () => void;
  remove?: () => void;
}

export const folderMenuActions = defineContextMenuActions<FolderMenuTarget>([
  {
    id: 'new-note',
    label: 'New note',
    scope: 'single',
    visible: ({ target }) => Boolean(target.newNote),
    onSelect: ({ target }) => target.newNote?.(),
  },
  {
    id: 'new-subfolder',
    label: 'New subfolder',
    scope: 'single',
    visible: ({ target }) => Boolean(target.newSubfolder),
    onSelect: ({ target }) => target.newSubfolder?.(),
  },
  { kind: 'separator', id: 'sep-manage' },
  {
    id: 'rename',
    label: 'Rename',
    scope: 'single',
    visible: ({ target }) => Boolean(target.startRename),
    onSelect: ({ target }) => target.startRename?.(),
  },
  {
    id: 'move',
    label: 'Move…',
    scope: 'single',
    visible: ({ target }) => Boolean(target.move),
    onSelect: ({ target }) => target.move?.(),
  },
  {
    id: 'show-in-drive',
    label: 'Show in Drive',
    scope: 'single',
    visible: ({ target }) => Boolean(target.showInDrive),
    onSelect: ({ target }) => target.showInDrive?.(),
  },
  {
    id: 'delete',
    label: 'Move to Trash',
    scope: 'single',
    tone: 'danger',
    separatorBefore: true,
    visible: ({ target }) => Boolean(target.remove),
    onSelect: ({ target }) => target.remove?.(),
  },
]);

function hasFolderMenuActions(target: FolderMenuTarget): boolean {
  return Boolean(
    target.newNote ||
    target.newSubfolder ||
    target.startRename ||
    target.move ||
    target.showInDrive ||
    target.remove,
  );
}

function hasFolderOverlayOrInput(): boolean {
  return hasVisibleElement(
    '.notes-rename-folder input, .notes-new-folder-form input, dialog[open], [role="dialog"], [role="alertdialog"]',
  );
}

function wrapFolderMenuTarget(
  target: FolderMenuTarget,
  skipFinalFocus: () => void,
): FolderMenuTarget {
  return {
    folder: target.folder,
    newNote: target.newNote
      ? () => {
          skipFinalFocus();
          target.newNote!();
        }
      : undefined,
    newSubfolder: target.newSubfolder
      ? () => {
          skipFinalFocus();
          target.newSubfolder!();
        }
      : undefined,
    startRename: target.startRename
      ? () => {
          skipFinalFocus();
          target.startRename!();
        }
      : undefined,
    move: target.move
      ? () => {
          skipFinalFocus();
          target.move!();
        }
      : undefined,
    showInDrive: target.showInDrive
      ? () => {
          skipFinalFocus();
          target.showInDrive!();
        }
      : undefined,
    remove: target.remove,
  };
}

export interface FolderNavigation {
  userID: string;
  /** The selected folder's ID, when a folder (not All notes) is selected. */
  selectedID?: string;
  /** Folders that must stay open so the selected folder shows. */
  ancestors: ReadonlySet<string>;
  open: Record<string, boolean>;
  counts: ReadonlyMap<string, number>;
  /** Whether the Workspace allows dragging folders to move them. */
  canDrag?: boolean;
  /** The folder currently hovered as a valid drop target. */
  dropTargetID?: string;
  /** Suppress right-click menu on compact touch screens. */
  compact?: boolean;
  select: (folder: NoteFolder) => void;
  toggle: (folder: NoteFolder, expanded: boolean) => void;
  clearOpen?: (id: string) => void;
  startFolderDrag?: (
    event: DragEvent,
    folder: NoteFolder & { parent_id?: string },
    top: boolean,
  ) => void;
  endDrag?: () => void;
  dragOver: (event: DragEvent, folder: NoteFolder, ancestors: readonly string[]) => void;
  dragLeave?: (event: DragEvent, folder: NoteFolder) => void;
  drop: (event: DragEvent, folder: NoteFolder, ancestors: readonly string[]) => void;
  /** Creates a new note inside the folder; omitted when the Workspace is read-only. */
  newNote?: (folder: NoteFolder) => void;
  /** Opens the new-subfolder flow inside the folder; omitted when the Workspace is read-only. */
  newSubfolder?: (folder: NoteFolder) => void;
  /** Renames a folder inline; omitted when the Workspace is read-only. Rejects with the reason. */
  rename?: (folder: NoteFolder, name: string) => Promise<void>;
  /** Opens a rename dialog instead of inline rename (used inside the narrow folder picker popover). */
  openRenameDialog?: (folder: NoteFolder) => void;
  /** Opens the Move dialog for a folder; omitted when the Workspace is read-only. */
  move?: (folder: NoteFolder & { parent_id?: string }) => void;
  /** Opens the folder in Drive. */
  showInDrive?: (folder: NoteFolder) => void;
  /** Moves a folder to Trash, with Undo; omitted when the Workspace is read-only. */
  remove?: (folder: NoteFolder) => void;
}

/** `top` marks the registered Note Folders, which start open. */
export function NoteFolderTree({
  folders,
  nav,
  top = false,
}: {
  folders: readonly TreeNoteFolder[];
  nav: FolderNavigation;
  top?: boolean;
}) {
  const [renamingID, setRenamingID] = useState<string>();
  const registryRef = useRef(new Map<string, FolderMenuTarget>());
  const contextSkipFocusRef = useRef(false);

  const tree = (
    <NoteFolderBranchList
      folders={folders}
      nav={nav}
      top={top}
      branchAncestors={[]}
      renamingID={renamingID}
      setRenamingID={setRenamingID}
      registryRef={registryRef}
    />
  );

  if (!top) return tree;

  return (
    <ContextMenu<FolderMenuTarget>
      triggerClassName="notes-tree-context"
      actions={folderMenuActions}
      label={(state) =>
        state ? `Actions for folder ${state.target.folder.name}` : 'Folder actions'
      }
      markTarget
      suppressTouch={Boolean(nav.compact)}
      ignoreTouchEvents
      focusSelector=".notes-folder-button"
      onOpenChange={(open) => {
        if (open) contextSkipFocusRef.current = false;
      }}
      finalFocus={(state) => {
        if (contextSkipFocusRef.current) {
          contextSkipFocusRef.current = false;
          return false;
        }
        if (hasFolderOverlayOrInput()) {
          return false;
        }
        const button = state?.element.querySelector<HTMLElement>('.notes-folder-button');
        return button?.isConnected ? button : true;
      }}
      resolveTarget={(event) => {
        const target = event.target;
        const el =
          target instanceof Element ? target : target instanceof Node ? target.parentElement : null;
        const row = el?.closest<HTMLElement>('.notes-tree-row[data-folder-id]') ?? null;
        const id = row?.dataset.folderId;
        if (!row || !id) return null;
        const entry = registryRef.current.get(id);
        if (!entry || !hasFolderMenuActions(entry)) return null;
        return {
          id,
          element: row,
          target: wrapFolderMenuTarget(entry, () => {
            contextSkipFocusRef.current = true;
          }),
        };
      }}
    >
      {tree}
    </ContextMenu>
  );
}

function NoteFolderBranchList({
  folders,
  nav,
  top,
  parentID,
  branchAncestors,
  renamingID,
  setRenamingID,
  registryRef,
}: {
  folders: readonly TreeNoteFolder[];
  nav: FolderNavigation;
  top: boolean;
  parentID?: string;
  branchAncestors: readonly string[];
  renamingID?: string;
  setRenamingID: (id: string | undefined) => void;
  registryRef: MutableRefObject<Map<string, FolderMenuTarget>>;
}) {
  return (
    <ul className="notes-tree">
      {folders.map((folder) => (
        <NoteFolderBranch
          key={folder.id}
          folder={folder}
          nav={nav}
          top={top}
          parentID={parentID}
          branchAncestors={branchAncestors}
          renamingID={renamingID}
          setRenamingID={setRenamingID}
          registryRef={registryRef}
        />
      ))}
    </ul>
  );
}

function NoteFolderBranch({
  folder,
  nav,
  top,
  parentID,
  branchAncestors,
  renamingID,
  setRenamingID,
  registryRef,
}: {
  folder: TreeNoteFolder;
  nav: FolderNavigation;
  top: boolean;
  parentID?: string;
  branchAncestors: readonly string[];
  renamingID?: string;
  setRenamingID: (id: string | undefined) => void;
  registryRef: MutableRefObject<Map<string, FolderMenuTarget>>;
}) {
  const current = nav.selectedID === folder.id;
  const hasSubfolders = top ? true : (folder.has_subfolders ?? true);
  const openState = nav.open[folder.id];
  const expanded = hasSubfolders && (openState ?? (top || nav.ancestors.has(folder.id)));

  const { clearOpen } = nav;
  const prevHasSubfolders = useRef(folder.has_subfolders);
  useEffect(() => {
    const hadSubfolders = prevHasSubfolders.current;
    prevHasSubfolders.current = folder.has_subfolders;
    if (hadSubfolders !== false && folder.has_subfolders === false && openState !== undefined) {
      clearOpen?.(folder.id);
    }
  }, [clearOpen, folder.has_subfolders, folder.id, openState]);

  const query = useListing(nav.userID, folder.id, true, undefined, expanded);
  const children: TreeNoteFolder[] = (
    query.data?.pages.flatMap((page) => page.items ?? []) ?? []
  ).map((item) => ({
    id: item.id,
    name: item.name,
    path: item.path,
    has_subfolders: item.has_subfolders,
  }));
  const loadedEmpty = expanded && query.isSuccess && children.length === 0 && !query.hasNextPage;
  const canExpand = hasSubfolders && !loadedEmpty;
  const count = nav.counts.get(folder.id) ?? 0;
  const renaming = renamingID === folder.id;
  // The registered Note Folders stay put (create & Show in Drive only);
  // folders inside them can also be renamed, moved, dragged, and deleted.
  const protectedRoot = top || folder.path === 'Notes';
  const { rename, openRenameDialog, move, remove } = protectedRoot ? {} : nav;
  const { newNote, newSubfolder, showInDrive } = nav;
  const draggable = Boolean(nav.canDrag && !protectedRoot);
  const childAncestors = [...branchAncestors, folder.id];
  const menuTarget: FolderMenuTarget = {
    folder,
    newNote: newNote ? () => newNote(folder) : undefined,
    newSubfolder: newSubfolder ? () => newSubfolder(folder) : undefined,
    startRename: openRenameDialog
      ? () => openRenameDialog(folder)
      : rename
        ? () => setRenamingID(folder.id)
        : undefined,
    move: move ? () => move({ ...folder, parent_id: parentID }) : undefined,
    showInDrive: showInDrive ? () => showInDrive(folder) : undefined,
    remove: remove ? () => remove(folder) : undefined,
  };
  const hasMenu = hasFolderMenuActions(menuTarget);

  useLayoutEffect(() => {
    const map = registryRef.current;
    if (hasMenu) {
      map.set(folder.id, menuTarget);
    } else {
      map.delete(folder.id);
    }
    return () => {
      if (map.get(folder.id)?.folder.id === folder.id) map.delete(folder.id);
    };
  });

  const countDescID = useId();

  return (
    <li>
      <div
        className="notes-tree-row"
        data-folder-id={folder.id}
        aria-current={current || undefined}
        data-menu={hasMenu ? true : undefined}
        data-drive-drop={nav.dropTargetID === folder.id ? 'true' : undefined}
        onDragOver={(event) => nav.dragOver(event, folder, branchAncestors)}
        onDragLeave={(event) => nav.dragLeave?.(event, folder)}
        onDrop={(event) => nav.drop(event, folder, branchAncestors)}
      >
        {canExpand ? (
          <Tip label={(expanded ? 'Collapse ' : 'Expand ') + folder.name}>
            <button
              type="button"
              className="notes-folder-disclosure"
              aria-expanded={expanded}
              aria-label={(expanded ? 'Collapse ' : 'Expand ') + folder.name}
              onClick={() => nav.toggle(folder, !expanded)}
            >
              <ChevronRight size={14} strokeWidth={1.75} aria-hidden="true" />
            </button>
          </Tip>
        ) : (
          <span className="notes-folder-spacer" aria-hidden="true" />
        )}
        {renaming && rename ? (
          <RenameFolder folder={folder} rename={rename} done={() => setRenamingID(undefined)} />
        ) : (
          <>
            <button
              type="button"
              className="notes-folder-button"
              aria-current={current || undefined}
              aria-describedby={countDescID}
              draggable={draggable}
              onDragStart={(event) =>
                nav.startFolderDrag?.(event, { ...folder, parent_id: parentID }, top)
              }
              onDragEnd={() => nav.endDrag?.()}
              onClick={() => nav.select(folder)}
              onDoubleClick={
                canExpand
                  ? (event) => {
                      if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
                      event.preventDefault();
                      nav.toggle(folder, !expanded);
                    }
                  : undefined
              }
            >
              <Folder size={16} strokeWidth={1.5} aria-hidden="true" />
              <bdi>{folder.name}</bdi>
              {count > 0 && (
                <span className="notes-count" aria-hidden="true">
                  {count}
                </span>
              )}
            </button>
            <span id={countDescID} className="sr-only">
              {count === 1 ? '1 note' : `${count} notes`}
            </span>
            {hasMenu && <FolderMoreMenu folderName={folder.name} menuTarget={menuTarget} />}
          </>
        )}
      </div>
      {expanded && canExpand && (
        <div className="notes-branch">
          {query.isError && !query.data && (
            <button type="button" className="secondary-button" onClick={() => void query.refetch()}>
              Reload subfolders
            </button>
          )}
          {children.length > 0 && (
            <NoteFolderBranchList
              folders={children}
              nav={nav}
              top={false}
              parentID={folder.id}
              branchAncestors={childAncestors}
              renamingID={renamingID}
              setRenamingID={setRenamingID}
              registryRef={registryRef}
            />
          )}
          {(query.hasNextPage || query.isFetchingNextPage || query.isFetchNextPageError) && (
            <ListEnd
              list={query}
              loading="Loading more folders…"
              error="Could not load more folders."
              scrollMargin="240px"
              compact
              testID={`notes-folder-tree-end-${folder.id}`}
            />
          )}
        </div>
      )}
    </li>
  );
}

function FolderMoreMenu({
  folderName,
  menuTarget,
}: {
  folderName: string;
  menuTarget: FolderMenuTarget;
}) {
  const skipFocusRef = useRef(false);
  const label = `Actions for folder ${folderName}`;
  return (
    <Menu
      side="bottom"
      align="start"
      label={label}
      onOpenChange={(open) => {
        if (open) skipFocusRef.current = false;
      }}
      finalFocus={() => {
        if (skipFocusRef.current) {
          skipFocusRef.current = false;
          return false;
        }
        return hasFolderOverlayOrInput() ? false : true;
      }}
      trigger={
        <MenuTrigger
          render={
            <IconButton
              icon={Ellipsis}
              label="More actions"
              size={14}
              aria-label={label}
              className="notes-folder-menu"
            />
          }
        />
      }
    >
      <ContextMenuActionList
        entries={folderMenuActions}
        context={{
          target: wrapFolderMenuTarget(menuTarget, () => {
            skipFocusRef.current = true;
          }),
          count: 1,
        }}
      />
    </Menu>
  );
}

export interface NoteListProps {
  notes: readonly ListedNote[];
  pinned: readonly ListedNote[];
  others: readonly ListedNote[];
  isPending: boolean;
  isError: boolean;
  error: unknown;
  hasData: boolean;
  list: PagedList;
  pageCount: number;
  refetch: () => void;
  selection: SelectionController<ListedNote>;
  view: NotesView;
  comfortable: boolean;
  phone?: boolean;
  searching?: boolean;
  activeNoteID?: string;
  scrollContainerRef?: RefObject<HTMLElement | null>;
  handleRef?: Ref<NoteListHandle>;
  canDrag: boolean;
  /** Whether the Workspace permits mutating/trashing notes via touch swipe actions. */
  canDelete?: boolean;
  /** The `in` search value list links carry, so the list stays put when a note opens. */
  linkIn: string;
  pin: (note: ListedNote) => void | boolean | Promise<void | boolean>;
  onTrash?: (note: ListedNote) => void | boolean | Promise<void | boolean>;
  pinPending: boolean;
  /** Scope key for resetting SwipeableRow state when switching folders or views. */
  swipeResetScope?: string;
  startDrag: (event: DragEvent, note: ListedNote) => void;
  endDrag: () => void;
  /** The ⋯ and right-click actions for a single row. */
  actions: (note: ListedNote) => NoteMenuActions;
  /** Right-click actions when 2+ notes are selected. */
  batchActions: (selected: readonly ListedNote[]) => NoteMenuActions;
  /** A row to move keyboard focus to once it shows, such as the next note after a delete. */
  focusID?: string;
  onFocused: () => void;
}

export function NoteRows(props: NoteListProps) {
  const {
    notes,
    pinned,
    others,
    isPending,
    isError,
    error,
    hasData,
    list,
    pageCount,
    refetch,
    selection,
    view,
    phone = false,
    actions,
    batchActions,
  } = props;

  const model = useMemo(
    () => buildNotesVirtualItems({ viewKind: view.kind, notes, pinned, others }),
    [view.kind, notes, pinned, others],
  );

  if (isPending) return <p className="notes-list-status">Loading notes…</p>;
  if (isIndexing(error) && !hasData) return <p className="notes-list-status">Indexing notes…</p>;
  if (isError && !hasData)
    return (
      <button type="button" className="secondary-button" onClick={refetch}>
        Reload notes
      </button>
    );

  return (
    <>
      {notes.length > 0 && (
        <NoteContextMenu
          selection={selection}
          actionsFor={(id, count) => {
            if (count > 1) {
              const selected = selection.selectedItems;
              if (selected.length > 1) {
                return { title: `${selected.length} notes`, actions: batchActions(selected) };
              }
            }
            const note = notes.find((item) => item.id === id);
            return note && { title: note.title, actions: actions(note) };
          }}
        >
          <SwipeableListProvider>
            {phone ? (
              <NotesVirtualListWindow key="window" {...props} phone model={model} />
            ) : (
              <NotesVirtualListElement key="element" {...props} phone={false} model={model} />
            )}
          </SwipeableListProvider>
        </NoteContextMenu>
      )}
      {notes.length === 0 &&
        !list.hasNextPage &&
        (view.kind === 'pinned' ? (
          <p className="notes-list-status" data-testid="notes-pinned-empty">
            No pinned notes yet. Pin a note to keep it handy here.
          </p>
        ) : view.kind === 'recent' ? (
          <p className="notes-list-status" data-testid="notes-recent-empty">
            No recent notes yet.
          </p>
        ) : (
          <p className="notes-list-status">No notes in this folder</p>
        ))}
      <ListEnd
        list={list}
        loading="Loading more notes…"
        error="Could not load more notes."
        end={pageCount > 1 ? 'No more notes' : undefined}
        testID="notes-list-end"
      />
    </>
  );
}

interface NotesVirtualListProps extends NoteListProps {
  phone: boolean;
  model: NotesVirtualModel;
}

function NotesVirtualListElement(props: NotesVirtualListProps) {
  const groupsRef = useRef<HTMLDivElement>(null);
  const [focusedNoteID, setFocusedNoteID] = useState<string | null>(null);
  const pendingFocusRef = useRef<{ id: string; target: 'link' | 'pin'; notify?: boolean } | null>(
    null,
  );
  const { model, comfortable, view, searching, scrollContainerRef } = props;
  const showFolder = view.kind === 'all' || view.kind === 'recent' || view.kind === 'pinned';

  const focusedIdx = focusedNoteID ? model.indexByNoteID.get(focusedNoteID) : undefined;
  const pinnedIndices = useMemo(
    () => (focusedIdx !== undefined ? [focusedIdx] : undefined),
    [focusedIdx],
  );
  const rangeExtractor = useMemo(
    () =>
      buildStickyRangeExtractor({ stickyIndices: [], pinnedIndices, count: model.items.length }),
    [pinnedIndices, model.items.length],
  );

  const virtualizer = useVirtualizer({
    count: model.items.length,
    getScrollElement: () =>
      scrollContainerRef?.current ??
      groupsRef.current?.closest<HTMLElement>('.notes-list-nav') ??
      null,
    estimateSize: (index) =>
      estimateNoteListItemHeight(model.items[index], { comfortable, showFolder, phone: false }),
    getItemKey: (index) => model.items[index]?.key ?? index,
    measureElement: safeMeasureElement,
    observeElementRect: safeObserveElementRect,
    initialRect: DEFAULT_VIRTUAL_INITIAL_RECT,
    overscan: 6,
    rangeExtractor,
    useFlushSync: false,
  });

  useActivityVirtualizerMeasure(
    virtualizer,
    `${comfortable ? 'c' : 'k'}:${showFolder ? 'f' : 'n'}:${searching ? 's' : 'l'}`,
  );

  return (
    <NotesVirtualListBody
      {...props}
      groupsRef={groupsRef}
      virtualizer={virtualizer}
      scrollMargin={0}
      setFocusedNoteID={setFocusedNoteID}
      pendingFocusRef={pendingFocusRef}
    />
  );
}

function NotesVirtualListWindow(props: NotesVirtualListProps) {
  const groupsRef = useRef<HTMLDivElement>(null);
  const [focusedNoteID, setFocusedNoteID] = useState<string | null>(null);
  const pendingFocusRef = useRef<{ id: string; target: 'link' | 'pin'; notify?: boolean } | null>(
    null,
  );
  const { model, comfortable, view, searching } = props;
  const showFolder = view.kind === 'all' || view.kind === 'recent' || view.kind === 'pinned';

  const scrollMargin = useWindowScrollMargin(groupsRef, true);
  const focusedIdx = focusedNoteID ? model.indexByNoteID.get(focusedNoteID) : undefined;
  const pinnedIndices = useMemo(
    () => (focusedIdx !== undefined ? [focusedIdx] : undefined),
    [focusedIdx],
  );
  const rangeExtractor = useMemo(
    () =>
      buildStickyRangeExtractor({ stickyIndices: [], pinnedIndices, count: model.items.length }),
    [pinnedIndices, model.items.length],
  );

  const virtualizer = useWindowVirtualizer({
    count: model.items.length,
    estimateSize: (index) =>
      estimateNoteListItemHeight(model.items[index], { comfortable, showFolder, phone: true }),
    getItemKey: (index) => model.items[index]?.key ?? index,
    measureElement: safeMeasureElement,
    initialRect: DEFAULT_VIRTUAL_INITIAL_RECT,
    overscan: 6,
    scrollMargin,
    rangeExtractor,
    useFlushSync: false,
  });

  useActivityVirtualizerMeasure(
    virtualizer,
    `phone:${comfortable ? 'c' : 'k'}:${showFolder ? 'f' : 'n'}:${searching ? 's' : 'l'}`,
  );

  return (
    <NotesVirtualListBody
      {...props}
      groupsRef={groupsRef}
      virtualizer={virtualizer}
      scrollMargin={scrollMargin}
      setFocusedNoteID={setFocusedNoteID}
      pendingFocusRef={pendingFocusRef}
    />
  );
}

function NotesVirtualListBody<TScrollElement extends Element | Window>({
  notes,
  pinned,
  others,
  selection,
  view,
  comfortable,
  phone,
  activeNoteID,
  handleRef,
  canDrag,
  canDelete = false,
  linkIn,
  pin,
  onTrash,
  pinPending,
  swipeResetScope,
  startDrag,
  endDrag,
  actions,
  focusID,
  onFocused,
  model,
  groupsRef,
  virtualizer,
  scrollMargin,
  setFocusedNoteID,
  pendingFocusRef,
}: NotesVirtualListProps & {
  groupsRef: RefObject<HTMLDivElement | null>;
  virtualizer: Virtualizer<TScrollElement, Element>;
  scrollMargin: number;
  setFocusedNoteID: (id: string | null) => void;
  pendingFocusRef: RefObject<{ id: string; target: 'link' | 'pin'; notify?: boolean } | null>;
}) {
  // A row that moves into or out of Pinned is a new element, so focus is put
  // back on its pin button once the list shows it in its new group.
  const moving = useRef<{ id: string; pinned: boolean } | null>(null);

  const scrollToNote = useMemo(
    () =>
      (
        id: string,
        options?: {
          focus?: boolean;
          focusTarget?: 'link' | 'pin';
          align?: 'auto' | 'center' | 'start' | 'end';
          notify?: boolean;
        },
      ) => {
        const idx = model.indexByNoteID.get(id);
        if (idx === undefined) return;
        virtualizer.scrollToIndex(idx, { align: options?.align ?? 'auto' });
        if (options?.focus) {
          const target = options.focusTarget ?? 'link';
          const selector = target === 'pin' ? '.notes-pin' : '.notes-list-link';
          setFocusedNoteID(id);
          const existing = groupsRef.current?.querySelector<HTMLElement>(
            `[data-note-id="${CSS.escape(id)}"] ${selector}`,
          );
          if (existing) {
            pendingFocusRef.current = null;
            if (existing !== document.activeElement) existing.focus({ preventScroll: true });
            if (options.notify) onFocused();
          } else {
            pendingFocusRef.current = { id, target, notify: options.notify };
          }
        }
      },
    [groupsRef, model.indexByNoteID, onFocused, pendingFocusRef, setFocusedNoteID, virtualizer],
  );

  useImperativeHandle(
    handleRef,
    () => ({
      scrollToNote: (id, options) => scrollToNote(id, options),
    }),
    [scrollToNote],
  );

  useLayoutEffect(() => {
    const target = moving.current;
    if (target) {
      const note = notes.find((item) => item.id === target.id);
      if (!note || note.pinned === target.pinned) {
        moving.current = null;
        if (note) {
          scrollToNote(note.id, { focus: true, focusTarget: 'pin', align: 'auto' });
        }
      }
    }
    if (focusID && model.indexByNoteID.has(focusID)) {
      scrollToNote(focusID, { focus: true, focusTarget: 'link', align: 'auto', notify: true });
    }
    const pending = pendingFocusRef.current;
    if (!pending) return;
    const selector = pending.target === 'pin' ? '.notes-pin' : '.notes-list-link';
    const el = groupsRef.current?.querySelector<HTMLElement>(
      `[data-note-id="${CSS.escape(pending.id)}"] ${selector}`,
    );
    if (!el) return;
    pendingFocusRef.current = null;
    if (el !== document.activeElement) el.focus({ preventScroll: true });
    if (pending.notify) onFocused();
  });

  const virtualItems = virtualizer.getVirtualItems();
  const totalSize = virtualizer.getTotalSize();
  const showFolder = view.kind === 'all' || view.kind === 'recent' || view.kind === 'pinned';

  const renderNoteRow = (
    vItem: (typeof virtualItems)[number],
    item: Extract<NotesVirtualItem, { kind: 'note' }>,
    originOffset = 0,
  ) => {
    const { note, rowIndex, isFirstInGroup, prevNoteID } = item;
    const itemProps = selection.getItemProps(note);
    const isRowHighlighted = itemProps['data-selected'] === 'true' || activeNoteID === note.id;
    const isPrevHighlighted = Boolean(
      prevNoteID && (selection.isSelected(prevNoteID) || activeNoteID === prevNoteID),
    );
    const showDivider = !isFirstInGroup && !isRowHighlighted && !isPrevHighlighted;
    const offsetY = vItem.start - scrollMargin - originOffset;
    const swipe = buildNoteRowSwipeActions({
      note,
      pinned: note.pinned,
      viewKind: view.kind,
      canDelete,
      touchSelecting: selection.touchMode,
      onPin: () => pin(note),
      onTrash: onTrash ? () => onTrash(note) : undefined,
    });
    const resetKey = swipeResetScope ? `${swipeResetScope}:${note.id}` : note.id;

    return (
      <li
        key={note.id}
        ref={virtualizer.measureElement}
        data-index={vItem.index}
        aria-posinset={rowIndex + 1}
        aria-setsize={notes.length}
        className="notes-list-row"
        data-pinned={note.pinned || undefined}
        data-note-id={note.id}
        data-divider={showDivider ? 'true' : undefined}
        style={{
          position: 'absolute',
          top: 0,
          left: 0,
          width: '100%',
          transform: `translateY(${offsetY}px)`,
        }}
        {...itemProps}
      >
        <SwipeableRow
          rowId={note.id}
          resetKey={resetKey}
          foregroundClassName="notes-list-row-content"
          leftActions={swipe.leftActions}
          rightActions={swipe.rightActions}
          enabled={swipe.enabled}
        >
          <Link
            to="/notes/$noteId"
            params={{ noteId: note.id }}
            search={{ in: linkIn }}
            className="notes-list-link"
            aria-labelledby={`note-row-${note.id}`}
            aria-describedby={`note-row-${note.id}-meta`}
            activeProps={{ 'aria-current': 'page' }}
            draggable={canDrag && !phone}
            onClick={() => selection.setSingle(note.id)}
            onDragStart={(event) => startDrag(event, note)}
            onDragEnd={endDrag}
          >
            <span className="notes-list-title" id={`note-row-${note.id}`}>
              <bdi>{note.title}</bdi>
            </span>
            <span className="notes-list-meta" id={`note-row-${note.id}-meta`}>
              <RelativeTime value={note.modified_at} className="notes-list-time" />
              <Suspense fallback={null}>
                <NotePreviewText markdown={note.preview_markdown ?? ''} title={note.title} />
              </Suspense>
            </span>
            {showFolder && (
              <span className="notes-list-folder">
                <Folder size={12} strokeWidth={1.75} aria-hidden="true" />
                <bdi>{folderName(note.path)}</bdi>
              </span>
            )}
          </Link>
          <NoteMenuButton
            title={note.title}
            actions={actions(note)}
            className="notes-row-menu"
            row=".notes-list-row"
          />
          <Tip label={note.pinned ? 'Unpin' : 'Pin'}>
            <button
              type="button"
              className="icon-button notes-pin"
              aria-label={note.pinned ? `Unpin ${note.title}` : `Pin ${note.title}`}
              aria-pressed={note.pinned}
              aria-disabled={pinPending}
              onClick={(event) => {
                if (pinPending) return;
                if (event.currentTarget === document.activeElement)
                  moving.current = { id: note.id, pinned: !note.pinned };
                void pin(note);
              }}
            >
              <Pin
                size={16}
                strokeWidth={1.5}
                aria-hidden="true"
                fill={note.pinned ? 'currentColor' : 'none'}
              />
            </button>
          </Tip>
        </SwipeableRow>
      </li>
    );
  };

  let pinnedHeaderVItem: (typeof virtualItems)[number] | undefined;
  let othersHeaderVItem: (typeof virtualItems)[number] | undefined;
  const pinnedRowVItems: Array<{
    vItem: (typeof virtualItems)[number];
    item: Extract<NotesVirtualItem, { kind: 'note' }>;
  }> = [];
  const othersRowVItems: Array<{
    vItem: (typeof virtualItems)[number];
    item: Extract<NotesVirtualItem, { kind: 'note' }>;
  }> = [];
  const flatRowVItems: Array<{
    vItem: (typeof virtualItems)[number];
    item: Extract<NotesVirtualItem, { kind: 'note' }>;
  }> = [];

  for (const vItem of virtualItems) {
    const item = model.items[vItem.index];
    if (!item) continue;
    if (item.kind === 'header') {
      if (item.group === 'pinned') pinnedHeaderVItem = vItem;
      else othersHeaderVItem = vItem;
    } else if (item.group === 'pinned') {
      pinnedRowVItems.push({ vItem, item });
    } else if (item.group === 'others') {
      othersRowVItems.push({ vItem, item });
    } else {
      flatRowVItems.push({ vItem, item });
    }
  }

  // Compute exact section bounds from virtualizer measurements so each ARIA
  // <section> region (`Pinned` / `Notes`) has real non-zero layout geometry.
  const othersHeaderIndex = model.grouped && others.length > 0 ? 1 + pinned.length : -1;
  const othersHeaderCache =
    othersHeaderIndex >= 0 ? virtualizer.measurementsCache[othersHeaderIndex] : undefined;
  const pinnedSectionTop = 0;
  const othersSectionTop =
    othersHeaderCache !== undefined
      ? Math.max(0, othersHeaderCache.start - scrollMargin)
      : totalSize;
  const pinnedSectionHeight =
    othersHeaderIndex >= 0
      ? Math.max(1, othersSectionTop - pinnedSectionTop)
      : Math.max(1, totalSize);
  const othersSectionHeight =
    othersHeaderIndex >= 0 ? Math.max(1, totalSize - othersSectionTop) : 0;

  useEffect(() => {
    const groupsEl = groupsRef.current;
    if (!groupsEl) return;
    const handleFocusIn = (event: FocusEvent) => {
      const rowEl = (event.target as Element | null)?.closest<HTMLElement>('[data-note-id]');
      const id = rowEl?.dataset.noteId;
      if (id) setFocusedNoteID(id);
    };
    const handleFocusOut = (event: FocusEvent) => {
      if (!groupsEl.contains(event.relatedTarget as Node | null)) {
        setFocusedNoteID(null);
      }
    };
    groupsEl.addEventListener('focusin', handleFocusIn);
    groupsEl.addEventListener('focusout', handleFocusOut);
    return () => {
      groupsEl.removeEventListener('focusin', handleFocusIn);
      groupsEl.removeEventListener('focusout', handleFocusOut);
    };
  }, [groupsRef, setFocusedNoteID]);

  const setGroupsRef = useContainerKeyDown<HTMLDivElement>((event) => {
    if (event.defaultPrevented || event.isComposing) return;
    const target = event.target instanceof HTMLElement ? event.target : null;
    const onLink = Boolean(target?.matches('.notes-list-link'));
    const rowEl = target?.closest<HTMLElement>('[data-note-id]') ?? null;
    const rowID = rowEl?.dataset.noteId;

    // Ctrl/⌘+A selects every note in the list.
    if (
      event.key.toLowerCase() === 'a' &&
      (event.ctrlKey || event.metaKey) &&
      !event.altKey &&
      !event.shiftKey
    ) {
      if (notes.length === 0) return;
      event.preventDefault();
      selection.selectAll(true);
      return;
    }

    // Escape clears the active selection unless a menu or dialog is open to claim it.
    if (
      event.key === 'Escape' &&
      !event.altKey &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.shiftKey &&
      selection.hasSelection
    ) {
      if (document.querySelector('[role="menu"], [role="dialog"], [data-popup-open]')) return;
      event.preventDefault();
      selection.clear();
      return;
    }

    // ↑ and ↓ move between notes, Home and End to the first and last;
    // Shift extends selection; Enter opens the focused one, as any link does.
    const step = { ArrowDown: 1, ArrowUp: -1, Home: -Infinity, End: Infinity }[event.key];
    if (step !== undefined && !event.altKey && !event.ctrlKey && !event.metaKey && onLink) {
      const nextID = resolveNextNoteID(notes, rowID, step);
      event.preventDefault();
      if (nextID) {
        scrollToNote(nextID, { focus: true, focusTarget: 'link', align: 'auto' });
        if (event.shiftKey) {
          if (!selection.anchor && rowID) selection.setSingle(rowID);
          selection.select(nextID, 'range');
        } else {
          selection.setSingle(nextID);
        }
      }
      return;
    }

    // `x` toggles the focused row in selection.
    if (
      event.key.toLowerCase() === 'x' &&
      !event.altKey &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.shiftKey &&
      onLink &&
      rowID
    ) {
      event.preventDefault();
      selection.select(rowID, 'toggle');
      return;
    }
  }, groupsRef);

  return (
    <div
      className="notes-list-groups"
      ref={setGroupsRef}
      data-testid="notes-list"
      data-layout={comfortable ? 'comfortable' : 'compact'}
      data-virtualized="true"
      aria-rowcount={notes.length}
      style={{ height: `${totalSize}px`, position: 'relative' }}
    >
      {model.grouped ? (
        <>
          <section
            className="notes-list-group"
            aria-labelledby="notes-group-pinned"
            style={{
              position: 'absolute',
              top: `${pinnedSectionTop}px`,
              left: 0,
              width: '100%',
              height: `${pinnedSectionHeight}px`,
            }}
          >
            {pinnedHeaderVItem ? (
              <h3
                ref={virtualizer.measureElement}
                data-index={pinnedHeaderVItem.index}
                className="notes-list-group-heading"
                id="notes-group-pinned"
                style={{
                  position: 'absolute',
                  top: 0,
                  left: 0,
                  width: '100%',
                  transform: `translateY(${pinnedHeaderVItem.start - scrollMargin - pinnedSectionTop}px)`,
                }}
              >
                Pinned
              </h3>
            ) : (
              <h3 className="sr-only" id="notes-group-pinned">
                Pinned
              </h3>
            )}
            <ul className="notes-list" data-row-count={pinned.length}>
              {pinnedRowVItems.map(({ vItem, item }) =>
                renderNoteRow(vItem, item, pinnedSectionTop),
              )}
            </ul>
          </section>
          {others.length > 0 && (
            <section
              className="notes-list-group"
              aria-labelledby="notes-group-others"
              style={{
                position: 'absolute',
                top: `${othersSectionTop}px`,
                left: 0,
                width: '100%',
                height: `${othersSectionHeight}px`,
              }}
            >
              {othersHeaderVItem ? (
                <h3
                  ref={virtualizer.measureElement}
                  data-index={othersHeaderVItem.index}
                  className="notes-list-group-heading"
                  id="notes-group-others"
                  style={{
                    position: 'absolute',
                    top: 0,
                    left: 0,
                    width: '100%',
                    transform: `translateY(${othersHeaderVItem.start - scrollMargin - othersSectionTop}px)`,
                  }}
                >
                  Notes
                </h3>
              ) : (
                <h3 className="sr-only" id="notes-group-others">
                  Notes
                </h3>
              )}
              <ul className="notes-list" data-row-count={others.length}>
                {othersRowVItems.map(({ vItem, item }) =>
                  renderNoteRow(vItem, item, othersSectionTop),
                )}
              </ul>
            </section>
          )}
        </>
      ) : (
        <ul className="notes-list" data-row-count={notes.length}>
          {flatRowVItems.map(({ vItem, item }) => renderNoteRow(vItem, item, 0))}
        </ul>
      )}
    </div>
  );
}

function folderName(path: string) {
  const parent = path.slice(0, path.lastIndexOf('/'));
  return parent.slice(parent.lastIndexOf('/') + 1);
}

/** The folder's name as a field, in place, until Enter saves it or Escape puts it back. */
function RenameFolder({
  folder,
  rename,
  done,
}: {
  folder: NoteFolder;
  rename: (folder: NoteFolder, name: string) => Promise<void>;
  done: () => void;
}) {
  const [name, setName] = useState(folder.name);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string>();
  const cancelled = useRef(false);
  const inputRef = useAutoFocus<HTMLInputElement>();
  async function save() {
    const next = name.trim();
    if (pending || cancelled.current) return;
    if (!next || next === folder.name) return done();
    setPending(true);
    try {
      await rename(folder, next);
      done();
    } catch (reason) {
      setError(reason instanceof APIError ? reason.message : 'Could not rename the folder.');
      setPending(false);
    }
  }
  return (
    <form
      className="notes-new-folder-form notes-rename-folder"
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
    >
      <Folder size={16} strokeWidth={1.5} aria-hidden="true" />
      <input
        ref={inputRef}
        aria-label={`Rename folder ${folder.name}`}
        value={name}
        maxLength={255}
        disabled={pending}
        aria-invalid={error ? true : undefined}
        onFocus={(event) => event.currentTarget.select()}
        onChange={(event) => {
          setName(event.currentTarget.value);
          setError(undefined);
        }}
        onBlur={() => {
          if (!error) void save();
        }}
        onKeyDown={(event) => {
          if (event.key !== 'Escape') return;
          event.preventDefault();
          cancelled.current = true;
          done();
        }}
      />
      {error && (
        <p className="notes-new-folder-error" role="alert">
          {error}
        </p>
      )}
    </form>
  );
}
