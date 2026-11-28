import { Link } from '@tanstack/react-router';
import { ChevronRight, FileText, Folder, Pin } from 'lucide-react';
import { lazy, Suspense, type DragEvent } from 'react';
import { isIndexing, useListing } from '../drive/listing';
import { useNotesList, type ListedNote, type NoteFolder, type NotesSort } from './api';

const NotePreviewText = lazy(() => import('./preview-text'));

type PinNote = (note: ListedNote) => void;
type StartNoteDrag = (event: DragEvent, note: ListedNote) => void;

const dateLabel = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' });

export function NoteRows({ userID, sort, parentID, comfortable = false, filter = '', tag, pin, pinPending, startDrag, endDrag, noteID }: {
  userID: string; sort: NotesSort; parentID?: string; comfortable?: boolean; filter?: string; tag?: string;
  pin: PinNote; pinPending: boolean; startDrag: StartNoteDrag; endDrag: () => void; noteID?: string;
}) {
  const query = useNotesList(userID, sort, parentID, Boolean(parentID), comfortable, tag);
  const notes = (query.data?.pages.flatMap((page) => page.items ?? []) ?? []).filter((note) =>
    !filter || note.title.toLowerCase().includes(filter) || note.path.toLowerCase().includes(filter));
  if (query.isPending) return <p className="drive-tree-status">Loading notes…</p>;
  if (isIndexing(query.error)) return <p className="drive-tree-status">Indexing notes…</p>;
  if (query.isError && !query.data) return (
    <button type="button" className="secondary-button" onClick={() => void query.refetch()}>Reload notes</button>
  );
  return (
    <>
      {notes.length > 0 && (
        <ul className="notes-list" data-testid="notes-list">
          {notes.map((note) => (
            <li key={note.id} className="notes-list-row">
              <Link to="/notes/$noteId" params={{ noteId: note.id }} className="notes-list-link"
                activeProps={{ 'aria-current': 'page' }} draggable={note.id !== noteID}
                onDragStart={(event) => startDrag(event, note)} onDragEnd={endDrag}>
                <FileText size={15} aria-hidden="true" />
                <span className="notes-list-text">
                  <bdi>{note.title}</bdi>
                  {comfortable && <>
                    {note.preview_markdown && <Suspense fallback={null}>
                      <NotePreviewText markdown={note.preview_markdown} />
                    </Suspense>}
                    <small><bdi>{note.path.slice(0, note.path.lastIndexOf('/'))}</bdi></small>
                    <time dateTime={note.modified_at}>{dateLabel.format(new Date(note.modified_at))}</time>
                  </>}
                </span>
              </Link>
              <button type="button" className="icon-button notes-pin"
                aria-label={note.pinned ? `Unpin ${note.title}` : `Pin ${note.title}`}
                aria-pressed={note.pinned} aria-disabled={pinPending}
                onClick={() => { if (!pinPending) pin(note); }}>
                <Pin size={15} aria-hidden="true" fill={note.pinned ? 'currentColor' : 'none'} />
              </button>
            </li>
          ))}
        </ul>
      )}
      {notes.length === 0 && <p className="drive-tree-status">{filter || tag ? 'No matching notes' : 'No notes in this folder'}</p>}
      {query.hasNextPage && <button type="button" className="secondary-button" disabled={query.isFetchingNextPage}
        onClick={() => void query.fetchNextPage()}>{query.isFetchingNextPage ? 'Loading…' : 'Load more notes'}</button>}
    </>
  );
}

export interface NoteNavigation {
  userID: string;
  sort: NotesSort;
  noteID?: string;
  activeFolder: NoteFolder;
  comfortable: boolean;
  open: Record<string, boolean>;
  onFolder: (folder: NoteFolder, expanded: boolean) => void;
  pin: PinNote;
  pinPending: boolean;
  startDrag: StartNoteDrag;
  endDrag: () => void;
  dragOver: (event: DragEvent, folder: NoteFolder) => void;
  drop: (event: DragEvent, folder: NoteFolder) => void;
}

export function NoteFolderTree({ folders, nav }: { folders: readonly NoteFolder[]; nav: NoteNavigation }) {
  return (
    <ul className="notes-tree">
      {folders.map((folder) => <NoteFolderBranch key={folder.id} folder={folder} nav={nav} />)}
    </ul>
  );
}

function NoteFolderBranch({ folder, nav }: { folder: NoteFolder; nav: NoteNavigation }) {
  const current = nav.activeFolder.id === folder.id;
  const expanded = nav.activeFolder.path.startsWith(folder.path + '/') || (nav.open[folder.id] ?? current);
  const query = useListing(nav.userID, folder.id, true, undefined, expanded);
  const children = query.data?.pages.flatMap((page) => page.items ?? []) ?? [];
  return (
    <li>
      <button type="button" className="notes-folder-toggle" aria-expanded={expanded} aria-current={current || undefined}
        onClick={() => nav.onFolder(folder, current ? !expanded : true)}
        onDragOver={(event) => nav.dragOver(event, folder)} onDrop={(event) => nav.drop(event, folder)}>
        <ChevronRight className="notes-disclosure" size={14} aria-hidden="true" />
        <Folder size={15} aria-hidden="true" /><bdi>{folder.name}</bdi>
      </button>
      {expanded && <div className="notes-branch">
        {query.isError && !query.data && <button type="button" className="secondary-button" onClick={() => void query.refetch()}>
          Reload subfolders
        </button>}
        {children.length > 0 && <NoteFolderTree folders={children} nav={nav} />}
        {query.hasNextPage && <button type="button" className="secondary-button" disabled={query.isFetchingNextPage}
          onClick={() => void query.fetchNextPage()}>Load more folders</button>}
        {!nav.comfortable && <NoteRows {...nav} parentID={folder.id} />}
      </div>}
    </li>
  );
}
