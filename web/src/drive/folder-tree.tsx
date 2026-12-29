import { Link } from '@tanstack/react-router';
import { ChevronRight, Folder } from 'lucide-react';
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
} from 'react';
import { ContextMenu, type ContextMenuEntry } from '../components/ui/context-menu';
import { Tip } from '../components/ui/icon-button';
import { hasVisibleElement } from '../lib/overlay-selectors';
import { ListEnd } from '../components/ui/list-end';
import type { DropTarget } from './entries';
import { isIndexing, useListing, type Item } from './listing';

function rejectDrop(event: DragEvent) {
  event.preventDefault();
  event.stopPropagation();
  event.dataTransfer.dropEffect = 'none';
}

interface TreeContext {
  userID: string;
  activeFolderID?: string;
  activeAncestors: ReadonlySet<string>;
  open: Record<string, boolean>;
  showHidden: boolean;
  readOnly: boolean;
  dropTarget: DropTarget;
  startDrag: (event: DragEvent, item: Item) => void;
  endDrag: () => void;
  toggle: (id: string, expanded: boolean) => void;
  clearOpen: (id: string) => void;
  folders: Map<string, Item>;
}

export function extractRootTreeFolders(
  pages: ReadonlyArray<{ readonly items?: readonly Item[] | null }> | undefined,
  hasNextPage: boolean,
): { readonly folders: Item[]; readonly hasMoreRootFolders: boolean } {
  const rootItems = pages?.flatMap((page) => page.items ?? []) ?? [];
  const folders = rootItems.filter((item) => item.kind === 'folder');
  // Root listings are ordered folders-first; once any non-folder appears, no
  // subsequent page can contain additional root folders.
  const hasMoreRootFolders =
    Boolean(hasNextPage) && rootItems.every((item) => item.kind === 'folder');
  return { folders, hasMoreRootFolders };
}

/**
 * Collapsible, lazy-loaded "My files" folder tree for the Drive sidebar.
 * Root folders load when the section is open; subfolders load only when their
 * branch is expanded or becomes an ancestor of the active folder.
 */
export function DriveFolderTree({
  userID,
  activeFolderID,
  activeAncestors,
  showHidden,
  dropTarget,
  startDrag,
  endDrag,
  readOnly,
  folderActions,
  compact = false,
}: {
  userID: string;
  activeFolderID?: string;
  activeAncestors: readonly string[];
  showHidden: boolean;
  dropTarget: DropTarget;
  startDrag: (event: DragEvent, item: Item) => void;
  endDrag: () => void;
  readOnly: boolean;
  folderActions?: readonly ContextMenuEntry<Item>[];
  compact?: boolean;
}) {
  const [sectionOpen, setSectionOpen] = useState(true);
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const foldersRef = useRef(new Map<string, Item>());
  const treeID = useId();
  const ancestorKey = activeAncestors.join('\0');
  const ancestorSet = useMemo(
    () => new Set(ancestorKey ? ancestorKey.split('\0') : []),
    [ancestorKey],
  );

  const clearOpen = useCallback((id: string) => {
    setOpen((current) => {
      if (!(id in current)) return current;
      const next = { ...current };
      delete next[id];
      return next;
    });
  }, []);

  // Navigating into a nested folder reveals it in the tree even if an ancestor
  // was previously collapsed by hand, and keeps those ancestors expanded if the
  // user navigates back up so double-clicking an ancestor cleanly collapses it.
  useEffect(() => {
    if (!activeFolderID || !ancestorKey) return;
    setOpen((current) => {
      let changed = false;
      const next = { ...current };
      for (const id of ancestorSet) {
        if (next[id] !== true) {
          next[id] = true;
          changed = true;
        }
      }
      return changed ? next : current;
    });
  }, [activeFolderID, ancestorKey, ancestorSet]);

  // Share Drive's canonical root listing (`folders_only: false`, sorted by name
  // ascending — folders first on the server) so opening Drive root issues a
  // single `/api/v1/drive/items` request instead of duplicate `false` + `true` fetches.
  const rootQuery = useListing(
    userID,
    undefined,
    false,
    { sort: 'name', order: 'asc', show_hidden: showHidden },
    sectionOpen,
  );
  const { folders, hasMoreRootFolders } = extractRootTreeFolders(
    rootQuery.data?.pages,
    Boolean(rootQuery.hasNextPage),
  );
  const rootTreeList = {
    hasNextPage: hasMoreRootFolders,
    isFetching: rootQuery.isFetching,
    isFetchingNextPage: rootQuery.isFetchingNextPage,
    isFetchNextPageError: rootQuery.isFetchNextPageError,
    fetchNextPage: rootQuery.fetchNextPage,
  };
  const indexing = isIndexing(rootQuery.error);

  const ctx: TreeContext = {
    userID,
    activeFolderID,
    activeAncestors: ancestorSet,
    open,
    showHidden,
    readOnly,
    dropTarget,
    startDrag,
    endDrag,
    toggle: (id, expanded) => setOpen((current) => ({ ...current, [id]: expanded })),
    clearOpen,
    folders: foldersRef.current,
  };

  const treeNav = (
    <nav className="drive-folder-tree" aria-label="My files" data-testid="drive-folder-tree">
      <div
        className="drive-tree-section-head"
        {...(readOnly ? undefined : dropTarget(undefined, [], 'tree'))}
      >
        <button
          type="button"
          className="drive-tree-section-toggle"
          aria-expanded={sectionOpen}
          aria-controls={treeID}
          onClick={() => setSectionOpen((current) => !current)}
        >
          <ChevronRight size={14} strokeWidth={1.75} aria-hidden="true" />
          <span>My files</span>
        </button>
      </div>
      {sectionOpen && (
        <div id={treeID} className="drive-tree-body">
          {rootQuery.isPending && <p className="drive-tree-status">Loading folders…</p>}
          {indexing && (
            <p className="drive-tree-status" role="status">
              Indexing files…
            </p>
          )}
          {rootQuery.isError && !indexing && !rootQuery.data && (
            <button
              type="button"
              className="secondary-button drive-tree-reload"
              onClick={() => void rootQuery.refetch()}
            >
              Reload folders
            </button>
          )}
          {rootQuery.isSuccess && folders.length === 0 && !hasMoreRootFolders && (
            <p className="drive-tree-status">No folders yet.</p>
          )}
          {folders.length > 0 && (
            <ul className="drive-tree-list">
              {folders.map((folder) => (
                <DriveFolderBranch key={folder.id} folder={folder} ancestors={[]} ctx={ctx} />
              ))}
            </ul>
          )}
          {rootQuery.data && (
            <ListEnd
              list={rootTreeList}
              loading="Loading more folders…"
              error="Could not load more folders."
              compact
              scrollMargin="120px"
              className="drive-tree-list-end"
              testID="drive-tree-root-list-end"
            />
          )}
        </div>
      )}
    </nav>
  );

  if (!folderActions) return treeNav;

  return (
    <ContextMenu<Item>
      triggerClassName="drive-folder-tree-context"
      actions={folderActions}
      label={(state) => (state ? `Actions for ${state.target.name}` : 'Drive folder actions')}
      markTarget
      suppressTouch={compact}
      ignoreTouchEvents
      focusSelector=".drive-tree-folder"
      finalFocus={(state) => {
        if (hasVisibleElement('dialog[open], [role="dialog"]')) return false;
        const link = state?.element.querySelector<HTMLElement>('.drive-tree-folder');
        return link?.isConnected ? link : true;
      }}
      resolveTarget={(event) => {
        const target = event.target;
        const el =
          target instanceof Element ? target : target instanceof Node ? target.parentElement : null;
        const row = el?.closest<HTMLElement>('.drive-tree-row[data-folder-id]') ?? null;
        const id = row?.dataset.folderId;
        if (!row || !id) return null;
        const folder = foldersRef.current.get(id);
        return folder ? { id, element: row, target: folder } : null;
      }}
    >
      {treeNav}
    </ContextMenu>
  );
}

function DriveFolderBranch({
  folder,
  ancestors,
  ctx,
}: {
  folder: Item;
  ancestors: readonly string[];
  ctx: TreeContext;
}) {
  useLayoutEffect(() => {
    const map = ctx.folders;
    map.set(folder.id, folder);
    return () => {
      if (map.get(folder.id) === folder) map.delete(folder.id);
    };
  }, [ctx.folders, folder]);

  const isCurrent = ctx.activeFolderID === folder.id;
  const isAncestor = ctx.activeAncestors.has(folder.id);
  const hasSubfolders = folder.has_subfolders ?? folder.item_count !== 0;
  const openState = ctx.open[folder.id];
  const expanded = hasSubfolders && (openState ?? isAncestor);

  const { clearOpen } = ctx;
  useEffect(() => {
    if (folder.has_subfolders === false && openState !== undefined) {
      clearOpen(folder.id);
    }
  }, [folder.has_subfolders, folder.id, openState, clearOpen]);

  const query = useListing(
    ctx.userID,
    folder.id,
    true,
    { sort: 'name', order: 'asc', show_hidden: ctx.showHidden },
    expanded,
  );
  const children = query.data?.pages.flatMap((page) => page.items ?? []) ?? [];
  const childAncestors = useMemo(() => [...ancestors, folder.id], [ancestors, folder.id]);
  const loadedEmpty = expanded && query.isSuccess && children.length === 0 && !query.hasNextPage;
  const canExpand = hasSubfolders && !loadedEmpty;
  const canDrop = !ctx.readOnly;
  const rowDropProps = !canDrop
    ? {}
    : folder.hidden
      ? { onDragOver: rejectDrop, onDrop: rejectDrop }
      : ctx.dropTarget(folder.id, ancestors, 'tree');
  const canDrag = !ctx.readOnly && !folder.hidden;

  return (
    <li className="drive-tree-item">
      <div
        className="drive-tree-row"
        data-folder-id={folder.id}
        data-active={isCurrent || undefined}
        data-active-ancestor={(!isCurrent && !expanded && isAncestor) || undefined}
        draggable={canDrag}
        onDragStart={canDrag ? (event) => ctx.startDrag(event, folder) : undefined}
        onDragEnd={canDrag ? ctx.endDrag : undefined}
        {...rowDropProps}
      >
        {canExpand ? (
          <Tip label={(expanded ? 'Collapse ' : 'Expand ') + folder.name}>
            <button
              type="button"
              className="drive-tree-disclosure"
              aria-expanded={expanded}
              aria-label={(expanded ? 'Collapse ' : 'Expand ') + folder.name}
              onClick={() => ctx.toggle(folder.id, !expanded)}
            >
              <ChevronRight size={14} strokeWidth={1.75} aria-hidden="true" />
            </button>
          </Tip>
        ) : (
          <span className="drive-tree-spacer" aria-hidden="true" />
        )}
        <Link
          to="/drive"
          search={{ folder: folder.id }}
          className="drive-tree-folder"
          aria-current={isCurrent ? 'page' : !expanded && isAncestor ? 'location' : undefined}
          draggable={false}
          title={folder.name}
          activeOptions={{ exact: true, includeSearch: true, explicitUndefined: true }}
          onDoubleClick={
            canExpand
              ? (event) => {
                  if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
                  event.preventDefault();
                  ctx.toggle(folder.id, !expanded);
                }
              : undefined
          }
        >
          <Folder size={16} strokeWidth={1.5} aria-hidden="true" />
          <bdi>{folder.name}</bdi>
        </Link>
      </div>
      {expanded && canExpand && (
        <div className="drive-tree-branch">
          {query.isPending && <p className="drive-tree-status">Loading…</p>}
          {query.isError && !query.data && (
            <button
              type="button"
              className="secondary-button drive-tree-reload"
              onClick={() => void query.refetch()}
            >
              Reload subfolders
            </button>
          )}
          {children.length > 0 && (
            <ul className="drive-tree-list">
              {children.map((child) => (
                <DriveFolderBranch
                  key={child.id}
                  folder={child}
                  ancestors={childAncestors}
                  ctx={ctx}
                />
              ))}
            </ul>
          )}
          {query.data && (
            <ListEnd
              list={query}
              loading="Loading more folders…"
              error="Could not load more folders."
              compact
              scrollMargin="120px"
              className="drive-tree-list-end"
              testID={`drive-tree-branch-list-end-${folder.id}`}
            />
          )}
        </div>
      )}
    </li>
  );
}
