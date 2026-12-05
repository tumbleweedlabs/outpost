import { Link } from '@tanstack/react-router';
import { ChevronRight, Ellipsis, Folder, Pin } from 'lucide-react';
import { lazy, Suspense, useLayoutEffect, useRef, useState, type DragEvent, type ReactNode } from 'react';
import { APIError } from '../api/result';
import { IconButton, Tip } from '../components/ui/icon-button';
import { Menu, MenuItem, MenuSeparator, MenuTrigger } from '../components/ui/menu';
import { RelativeTime } from '../components/ui/relative-time';
import { isIndexing, useListing } from '../drive/listing';
import { useNotesList, type ListedNote, type NoteFolder, type NotesSort } from './api';
import { NoteContextMenu, NoteMenuButton, type NoteMenuActions } from './note-actions';

const NotePreviewText = lazy(() => import('./note-preview'));

/** What the folders pane shows: every note, or one folder's own notes. */
export type NotesView = { kind: 'all' } | { kind: 'folder'; folder: NoteFolder };

export interface FolderNavigation {
  userID: string;
  /** The selected folder's ID, when a folder (not All notes) is selected. */
  selectedID?: string;
  /** Folders that must stay open so the selected folder shows. */
  ancestors: ReadonlySet<string>;
  open: Record<string, boolean>;
  counts: ReadonlyMap<string, number>;
  select: (folder: NoteFolder) => void;
  toggle: (folder: NoteFolder, expanded: boolean) => void;
  dragOver: (event: DragEvent, folder: NoteFolder) => void;
  drop: (event: DragEvent, folder: NoteFolder) => void;
  /** Renames a folder; omitted when the Workspace is read-only. Rejects with the reason. */
  rename?: (folder: NoteFolder, name: string) => Promise<void>;
  /** Moves a folder to Trash, with Undo; omitted when the Workspace is read-only. */
  remove?: (folder: NoteFolder) => void;
}

/** `top` marks the registered Note Folders, which start open. */
export function NoteFolderTree({ folders, nav, top = false }: { folders: readonly NoteFolder[]; nav: FolderNavigation; top?: boolean }) {
  return (
    <ul className="notes-tree">
      {folders.map((folder) => <NoteFolderBranch key={folder.id} folder={folder} nav={nav} top={top} />)}
    </ul>
  );
}

function NoteFolderBranch({ folder, nav, top }: { folder: NoteFolder; nav: FolderNavigation; top: boolean }) {
  const current = nav.selectedID === folder.id;
  const expanded = nav.open[folder.id] ?? (top || nav.ancestors.has(folder.id));
  const query = useListing(nav.userID, folder.id, true, undefined, expanded);
  const children = (query.data?.pages.flatMap((page) => page.items ?? []) ?? [])
    .map((item) => ({ id: item.id, name: item.name, path: item.path }));
  const empty = expanded && query.isSuccess && children.length === 0 && !query.hasNextPage;
  const count = nav.counts.get(folder.id) ?? 0;
  const [renaming, setRenaming] = useState(false);
  // The registered Note Folders stay put; folders inside them can be renamed and deleted.
  const { rename, remove } = top ? {} : nav;
  return (
    <li>
      <div className="notes-tree-row" aria-current={current || undefined} data-menu={rename || remove ? true : undefined}
        onDragOver={(event) => nav.dragOver(event, folder)} onDrop={(event) => nav.drop(event, folder)}>
        <Tip label={(expanded ? 'Collapse ' : 'Expand ') + folder.name}>
          <button type="button" className="notes-folder-disclosure" aria-expanded={expanded}
            aria-label={(expanded ? 'Collapse ' : 'Expand ') + folder.name} data-empty={empty || undefined}
            onClick={() => nav.toggle(folder, !expanded)}>
            <ChevronRight size={14} strokeWidth={1.75} aria-hidden="true" />
          </button>
        </Tip>
        {renaming && rename ? <RenameFolder folder={folder} rename={rename} done={() => setRenaming(false)} /> : <>
          <button type="button" className="notes-folder-button" aria-current={current || undefined}
            aria-description={count === 1 ? '1 note' : `${count} notes`} onClick={() => nav.select(folder)}>
            <Folder size={16} strokeWidth={1.5} aria-hidden="true" /><bdi>{folder.name}</bdi>
            {count > 0 && <span className="notes-count" aria-hidden="true">{count}</span>}
          </button>
          {(rename || remove) && <Menu side="bottom" align="start" label={`Actions for folder ${folder.name}`}
            trigger={<MenuTrigger render={<IconButton icon={Ellipsis} label="More actions" size={14}
              aria-label={`Actions for folder ${folder.name}`} className="notes-folder-menu" />} />}>
            {rename && <MenuItem className="menu-item" onClick={() => setRenaming(true)}>Rename</MenuItem>}
            {remove && <>
              <MenuSeparator className="menu-separator" />
              <MenuItem className="menu-item" data-tone="danger" onClick={() => remove(folder)}>Delete</MenuItem>
            </>}
          </Menu>}
        </>}
      </div>
      {expanded && <div className="notes-branch">
        {query.isError && !query.data && <button type="button" className="secondary-button" onClick={() => void query.refetch()}>
          Reload subfolders
        </button>}
        {children.length > 0 && <NoteFolderTree folders={children} nav={nav} />}
        {query.hasNextPage && <button type="button" className="secondary-button" disabled={query.isFetchingNextPage}
          onClick={() => void query.fetchNextPage()}>Load more folders</button>}
      </div>}
    </li>
  );
}

export interface NoteListProps {
  userID: string;
  sort: NotesSort;
  view: NotesView;
  comfortable: boolean;
  noteID?: string;
  /** The `in` search value list links carry, so the list stays put when a note opens. */
  linkIn: string;
  pin: (note: ListedNote) => void;
  pinPending: boolean;
  startDrag: (event: DragEvent, note: ListedNote) => void;
  endDrag: () => void;
  /** The ⋯ and right-click actions for a row. Delete on a focused row runs its `remove`. */
  actions: (note: ListedNote) => NoteMenuActions;
  /** A row to move keyboard focus to once it shows, such as the next note after a delete. */
  focusID?: string;
  onFocused: () => void;
}

export function NoteRows({
  userID, sort, view, comfortable, noteID, linkIn, pin, pinPending, startDrag, endDrag, actions, focusID, onFocused,
}: NoteListProps) {
  const parentID = view.kind === 'folder' ? view.folder.id : undefined;
  const query = useNotesList(userID, sort, parentID, Boolean(parentID), true);
  const notes = query.data?.pages.flatMap((page) => page.items ?? []) ?? [];
  const pinned = notes.filter((note) => note.pinned);
  const others = notes.filter((note) => !note.pinned);
  const groups = useRef<HTMLDivElement>(null);
  // A row that moves into or out of Pinned is a new element, so focus is put
  // back on its pin button once the list shows it in its new group.
  const moving = useRef<{ id: string; pinned: boolean } | null>(null);
  useLayoutEffect(() => {
    const target = moving.current;
    if (!target) return;
    const note = notes.find((item) => item.id === target.id);
    if (note && note.pinned !== target.pinned) return;
    moving.current = null;
    if (!note) return;
    const button = groups.current?.querySelector<HTMLButtonElement>(`[data-note-id="${CSS.escape(target.id)}"] .notes-pin`);
    if (button && button !== document.activeElement) button.focus();
  });
  useLayoutEffect(() => {
    if (!focusID) return;
    const link = groups.current?.querySelector<HTMLElement>(`[data-note-id="${CSS.escape(focusID)}"] .notes-list-link`);
    if (!link) return;
    link.focus();
    onFocused();
  });
  if (query.isPending) return <p className="notes-list-status">Loading notes…</p>;
  if (isIndexing(query.error)) return <p className="notes-list-status">Indexing notes…</p>;
  if (query.isError && !query.data) return (
    <button type="button" className="secondary-button" onClick={() => void query.refetch()}>Reload notes</button>
  );
  const row = (note: ListedNote) => (
    <li key={note.id} className="notes-list-row" data-pinned={note.pinned || undefined} data-note-id={note.id}>
      <Link to="/notes/$noteId" params={{ noteId: note.id }} search={{ in: linkIn }} className="notes-list-link"
        aria-labelledby={`note-row-${note.id}`} aria-describedby={`note-row-${note.id}-meta`}
        activeProps={{ 'aria-current': 'page' }} draggable={note.id !== noteID}
        onDragStart={(event) => startDrag(event, note)} onDragEnd={endDrag}>
        <span className="notes-list-title" id={`note-row-${note.id}`}><bdi>{note.title}</bdi></span>
        <span className="notes-list-meta" id={`note-row-${note.id}-meta`}>
          <RelativeTime value={note.modified_at} className="notes-list-time" />
          <Suspense fallback={null}>
            <NotePreviewText markdown={note.preview_markdown ?? ''} title={note.title} />
          </Suspense>
        </span>
        {view.kind === 'all' && <span className="notes-list-folder">
          <Folder size={12} strokeWidth={1.75} aria-hidden="true" /><bdi>{folderName(note.path)}</bdi>
        </span>}
      </Link>
      <NoteMenuButton title={note.title} actions={actions(note)} className="notes-row-menu" row=".notes-list-row" />
      <Tip label={note.pinned ? 'Unpin' : 'Pin'}>
        <button type="button" className="icon-button notes-pin"
          aria-label={note.pinned ? `Unpin ${note.title}` : `Pin ${note.title}`}
          aria-pressed={note.pinned} aria-disabled={pinPending}
          onClick={(event) => {
            if (pinPending) return;
            if (event.currentTarget === document.activeElement) moving.current = { id: note.id, pinned: !note.pinned };
            pin(note);
          }}>
          <Pin size={16} strokeWidth={1.5} aria-hidden="true" fill={note.pinned ? 'currentColor' : 'none'} />
        </button>
      </Tip>
    </li>
  );
  return (
    <>
      {notes.length > 0 && (
        <NoteContextMenu actionsFor={(id) => {
          const note = notes.find((item) => item.id === id);
          return note && { title: note.title, actions: actions(note) };
        }}>
          <div className="notes-list-groups" ref={groups} data-testid="notes-list" data-layout={comfortable ? 'comfortable' : 'compact'}
            onKeyDown={(event) => {
              // ↑ and ↓ move between notes, Home and End to the first and last;
              // Enter opens the focused one, as any link does.
              const step = { ArrowDown: 1, ArrowUp: -1, Home: -Infinity, End: Infinity }[event.key];
              if (step !== undefined && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey
                && event.target instanceof HTMLElement && event.target.matches('.notes-list-link')) {
                const links = [...event.currentTarget.querySelectorAll<HTMLElement>('.notes-list-link')];
                const index = links.indexOf(event.target);
                const next = links[Math.max(0, Math.min(links.length - 1, Number.isFinite(step) ? index + step : step < 0 ? 0 : links.length - 1))];
                event.preventDefault();
                next?.focus();
                return;
              }
              // Delete removes the focused row's note; on a Mac keyboard, ⌘⌫ does.
              if (event.key !== 'Delete' && !(event.key === 'Backspace' && event.metaKey)) return;
              // A held key would go on to delete the row that gets focus next.
              if (event.altKey || event.ctrlKey || event.shiftKey || event.repeat) return;
              const row = event.target instanceof Element ? event.target.closest<HTMLElement>('[data-note-id]') : null;
              const note = notes.find((item) => item.id === row?.dataset.noteId);
              const remove = note && actions(note).remove;
              if (!remove) return;
              event.preventDefault();
              remove();
            }}>
            {pinned.length > 0 ? <>
              <NoteGroup id="notes-group-pinned" label="Pinned">{pinned.map(row)}</NoteGroup>
              {others.length > 0 && <NoteGroup id="notes-group-others" label="Notes">{others.map(row)}</NoteGroup>}
            </> : <ul className="notes-list">{others.map(row)}</ul>}
          </div>
        </NoteContextMenu>
      )}
      {notes.length === 0 && <p className="notes-list-status">No notes in this folder</p>}
      {query.hasNextPage && <button type="button" className="secondary-button notes-list-more" disabled={query.isFetchingNextPage}
        onClick={() => void query.fetchNextPage()}>{query.isFetchingNextPage ? 'Loading…' : 'Load more notes'}</button>}
    </>
  );
}

function NoteGroup({ id, label, children }: { id: string; label: string; children: ReactNode }) {
  return (
    <section className="notes-list-group" aria-labelledby={id}>
      <h3 className="notes-list-group-heading" id={id}>{label}</h3>
      <ul className="notes-list">{children}</ul>
    </section>
  );
}

function folderName(path: string) {
  const parent = path.slice(0, path.lastIndexOf('/'));
  return parent.slice(parent.lastIndexOf('/') + 1);
}

/** The folder's name as a field, in place, until Enter saves it or Escape puts it back. */
function RenameFolder({ folder, rename, done }: {
  folder: NoteFolder; rename: (folder: NoteFolder, name: string) => Promise<void>; done: () => void;
}) {
  const [name, setName] = useState(folder.name);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string>();
  const cancelled = useRef(false);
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
    <form className="notes-new-folder-form notes-rename-folder" onSubmit={(event) => { event.preventDefault(); void save(); }}>
      <Folder size={16} strokeWidth={1.5} aria-hidden="true" />
      <input autoFocus aria-label={`Rename folder ${folder.name}`} value={name} maxLength={255} disabled={pending}
        aria-invalid={error ? true : undefined}
        onFocus={(event) => event.currentTarget.select()}
        onChange={(event) => { setName(event.currentTarget.value); setError(undefined); }}
        onBlur={() => { if (!error) void save(); }}
        onKeyDown={(event) => {
          if (event.key !== 'Escape') return;
          event.preventDefault();
          cancelled.current = true;
          done();
        }} />
      {error && <p className="notes-new-folder-error" role="alert">{error}</p>}
    </form>
  );
}
