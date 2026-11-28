import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Link, Outlet, useNavigate, useParams } from '@tanstack/react-router';
import { BookOpen, CalendarDays, FolderPlus, Plus } from 'lucide-react';
import { useCallback, useRef, useState } from 'react';
import { apiClient } from '../api/client';
import { APIError, checkResponse } from '../api/result';
import { isIndexing } from '../drive/listing';
import { DriveOrganizeDialog, runDriveAction } from '../drive/organize';
import { canTransferTo } from '../drive/transfer';
import { useDriveUploads } from '../drive/uploads';
import { PillarLayout } from '../shell/pillar-frame';
import { pillars } from '../shell/pillars';
import {
  createNoteRequest, newIdempotencyKey, useNoteFolders,
  type ListedNote, type NoteDocument, type NoteFolder,
} from './api';
import { AddNoteFolderDialog, NoteFolderManager } from './folders';
import { NoteFolderTree, NoteRows, type NoteNavigation } from './navigation';
import { NoteEditorPane } from './note-editor-pane';
import { NotesViewControls, useNotesPreferences } from './preferences';
import { TagBrowser } from './tag-browser';
import { isNoteSearchActive, NoteSearchBox, NoteSearchResultList, type NoteSearchParams } from './search';
import { NoteTemplateDialog } from './templates';
import { useToday } from './today';

const notesPillar = pillars.find((pillar) => pillar.path === '/notes')!;

export function NotesPage({ userID, search }: { userID: string; search: NoteSearchParams }) {
  const { noteId: noteID } = useParams({ strict: false });
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { canWrite, canDelete, readOnly } = useDriveUploads();
  const [justCreatedID, setJustCreatedID] = useState<string | null>(null);
  const [selectedFolder, setSelectedFolder] = useState<NoteFolder>();
  const [openFolders, setOpenFolders] = useState<Record<string, boolean>>({});
  const [pickerOpen, setPickerOpen] = useState(false);
  const [newFolderParent, setNewFolderParent] = useState<string>();
  const [templateParent, setTemplateParent] = useState<string>();
  const draggedNote = useRef<ListedNote>(null);

  const foldersQuery = useNoteFolders(userID);
  const prefs = useNotesPreferences(userID);
  const folders = foldersQuery.data ?? [];
  const activeFolder = selectedFolder && folders.some((root) =>
    selectedFolder.id === root.id || selectedFolder.path.startsWith(root.path + '/'))
    ? folders.find((root) => root.id === selectedFolder.id) ?? selectedFolder
    : folders[0];
  const indexing = isIndexing(foldersQuery.error);
  const searching = isNoteSearchActive(search);
  const today = useToday(userID);

  function updateSearch(next: NoteSearchParams, replace = false) {
    void navigate({ to: '/notes', search: next, replace });
  }

  async function refresh() {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ['notes', userID] }),
      queryClient.invalidateQueries({ queryKey: ['drive', userID] }),
    ]);
  }

  const createNote = useMutation({
    mutationFn: (parentID: string) => createNoteRequest({ parentID, idempotencyKey: newIdempotencyKey() }),
    onSuccess: (created) => {
      setJustCreatedID(created.id);
      void refresh();
      void navigate({ to: '/notes/$noteId', params: { noteId: created.id }, search: {} });
    },
  });

  const pin = useMutation({
    mutationFn: async (note: ListedNote) => {
      checkResponse(await apiClient.PUT('/api/v1/notes/{id}/pin', {
        params: { path: { id: note.id } }, body: { pinned: !note.pinned },
      }));
    },
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['notes', userID, 'list'] }),
  });

  const dropMove = useMutation({
    mutationFn: ({ note, folder }: { note: ListedNote; folder: NoteFolder }) =>
      runDriveAction({ kind: 'move', items: [note] }, folder.id),
    onSuccess: refresh,
  });

  const revealNote = useCallback((note: NoteDocument) => {
    if (!note.parent_id) return;
    const path = note.path.slice(0, note.path.lastIndexOf('/'));
    const folder = { id: note.parent_id, path, name: path.slice(path.lastIndexOf('/') + 1) };
    setSelectedFolder(folder);
    setOpenFolders((previous) => ({ ...previous, [folder.id]: true }));
  }, []);

  const folderNav: NoteNavigation | undefined = activeFolder && {
    userID, sort: prefs.sort, noteID, activeFolder, comfortable: prefs.layout === 'comfortable', open: openFolders,
    onFolder: (folder, expanded) => {
      setSelectedFolder(folder);
      setOpenFolders((previous) => ({ ...previous, [folder.id]: expanded }));
    },
    pin: (note) => pin.mutate(note),
    pinPending: pin.isPending,
    startDrag: (event, note) => {
      if (!canDelete || dropMove.isPending || note.id === noteID) {
        event.preventDefault();
        return;
      }
      draggedNote.current = note;
      event.dataTransfer.effectAllowed = 'move';
      event.dataTransfer.setData('text/plain', note.title);
    },
    endDrag: () => { draggedNote.current = null; },
    dragOver: (event, folder) => {
      const note = draggedNote.current;
      if (!note || !canTransferTo([note], folder.id, [])) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = 'move';
    },
    drop: (event, folder) => {
      const note = draggedNote.current;
      if (!note || !canTransferTo([note], folder.id, [])) return;
      event.preventDefault();
      draggedNote.current = null;
      dropMove.mutate({ note, folder });
    },
  };

  const error = today.error ?? createNote.error ?? pin.error ?? dropMove.error;
  const sidebar = (
    <div className="notes-sidebar">
      {canWrite && activeFolder && <div className="notes-capture-actions">
        <button type="button" className="primary-button notes-new-button" disabled={createNote.isPending || indexing}
          data-testid="new-note-button" onClick={() => createNote.mutate(activeFolder.id)}>
          <Plus size={16} aria-hidden="true" />{createNote.isPending ? 'Creating…' : 'New note'}
        </button>
        <button type="button" className="icon-button" title="New subfolder" aria-label="New subfolder"
          onClick={() => setNewFolderParent(activeFolder.id)}>
          <FolderPlus size={17} aria-hidden="true" />
        </button>
      </div>}
      {(canWrite || readOnly) && activeFolder && <div className="notes-template-actions">
        <button type="button" className="secondary-button" disabled={today.isPending || indexing} onClick={() => today.mutate()}>
          <CalendarDays size={16} aria-hidden="true" />Today
        </button>
        {canWrite && prefs.templatesFolderID && <button type="button" className="secondary-button" onClick={() => setTemplateParent(activeFolder.id)}>
          New from Template
        </button>}
      </div>}
      {readOnly && <p role="status">This Workspace is read-only.</p>}
      {error && <p className="drive-error" role="alert">{error instanceof APIError ? error.message : 'The Notes change could not be saved.'}</p>}
      <details>
        <summary>Manage Note Folders</summary>
        <NoteFolderManager userID={userID} canRegister={canWrite} />
      </details>
      {indexing && <p className="drive-tree-status" role="status">Indexing notes…</p>}
      {foldersQuery.isPending && <p>Loading Note Folders…</p>}
      {foldersQuery.isError && !indexing && <button type="button" className="secondary-button" onClick={() => void foldersQuery.refetch()}>
        Retry loading Note Folders
      </button>}
      <NoteSearchBox params={search} folder={activeFolder} onChange={updateSearch} live={!noteID} />
      {folderNav && <TagBrowser userID={userID} selected={search.tag}
        onSelect={(tag) => updateSearch({ ...search, tag })} />}
      {searching && noteID && <Link to="/notes" search={search} className="notes-list-link">Back to search results</Link>}
      {folderNav && !searching && <>
        <NotesViewControls prefs={prefs} />
        <div className="notes-browser" data-layout={prefs.layout}>
          <nav aria-label="Note Folders">
            <NoteFolderTree folders={folders} nav={folderNav} />
          </nav>
          {folderNav.comfortable && (
            <nav className="notes-list-nav" aria-label="Notes list">
              <NoteRows {...folderNav} parentID={folderNav.activeFolder.id} />
            </nav>
          )}
        </div>
      </>}
    </div>
  );

  const empty = foldersQuery.isSuccess && !activeFolder;
  return (
    <PillarLayout pillar={notesPillar} sidebar={sidebar}>
      {noteID ? (
        <NoteEditorPane key={noteID} userID={userID} itemID={noteID} surface="notes" onOpen={revealNote}
          autoFocusTitle={justCreatedID === noteID} onTitleFocused={() => setJustCreatedID(null)} />
      ) : searching ? (
        <NoteSearchResultList userID={userID} params={search} onSort={(sort) => updateSearch({ ...search, sort }, true)} />
      ) : (
        <section className="work-surface pillar-surface" aria-label="Notes">
          <div className="empty-state">
            <span className="empty-icon"><BookOpen aria-hidden="true" size={26} strokeWidth={1.5} /></span>
            <h2>{empty ? 'No registered Note Folders' : 'Select a note'}</h2>
            {empty && <p>{readOnly
              ? 'Open Markdown files as previews in Drive.'
              : 'Add a Drive folder to browse its Markdown files here.'}</p>}
            {canWrite && empty && <button type="button" className="primary-button" onClick={() => setPickerOpen(true)}>
              <FolderPlus size={16} aria-hidden="true" />Add Note Folder
            </button>}
          </div>
        </section>
      )}
      {pickerOpen && <AddNoteFolderDialog userID={userID} folders={folders} close={() => setPickerOpen(false)} />}
      {newFolderParent && <DriveOrganizeDialog userID={userID} action={{ kind: 'new-folder', parent: newFolderParent }}
        close={() => setNewFolderParent(undefined)} refresh={refresh}
        submit={async (action, value) => { await runDriveAction(action, value); await refresh(); }} />}
      {templateParent && prefs.templatesFolderID && <NoteTemplateDialog userID={userID} folderID={prefs.templatesFolderID}
        close={() => setTemplateParent(undefined)} action={{
          kind: 'create', parentID: templateParent,
          onCreate: (note) => {
            void refresh();
            void navigate({ to: '/notes/$noteId', params: { noteId: note.id }, search: {} });
          },
        }} />}
      <Outlet />
    </PillarLayout>
  );
}
