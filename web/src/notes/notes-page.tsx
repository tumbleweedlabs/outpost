import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Link, Outlet, useNavigate, useParams } from '@tanstack/react-router';
import { BookOpen, FileText, Folder, Plus, Search } from 'lucide-react';
import { useState } from 'react';
import { APIError } from '../api/result';
import { isIndexing } from '../drive/listing';
import { useDriveUploads } from '../drive/uploads';
import { PillarLayout } from '../shell/pillar-frame';
import { pillars } from '../shell/pillars';
import { createNoteRequest, newIdempotencyKey, useNoteFolders, useNotesList } from './api';
import { NoteEditorPane } from './note-editor-pane';

const notesPillar = pillars.find((pillar) => pillar.path === '/notes')!;

export function NotesPage({ userID }: { userID: string }) {
  const { noteId: noteID } = useParams({ strict: false });
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { canWrite, readOnly } = useDriveUploads();
  const [filter, setFilter] = useState('');
  const [justCreatedID, setJustCreatedID] = useState<string | null>(null);
  const [createError, setCreateError] = useState('');

  const foldersQuery = useNoteFolders(userID);
  const notesQuery = useNotesList(userID);

  const folders = foldersQuery.data ?? [];
  const allNotes = notesQuery.data?.pages.flatMap((page) => page.items ?? []) ?? [];
  const normalizedFilter = filter.trim().toLowerCase();
  const visibleNotes = normalizedFilter
    ? allNotes.filter(
        (note) =>
          note.title.toLowerCase().includes(normalizedFilter) ||
          (note.rel_path ?? note.path).toLowerCase().includes(normalizedFilter),
      )
    : allNotes;

  const indexing = isIndexing(foldersQuery.error) || isIndexing(notesQuery.error);

  const createNote = useMutation({
    mutationFn: async () => createNoteRequest({ idempotencyKey: newIdempotencyKey() }),
    onMutate: () => setCreateError(''),
    onSuccess: (created) => {
      setJustCreatedID(created.id);
      void queryClient.invalidateQueries({ queryKey: ['notes', userID] });
      void queryClient.invalidateQueries({ queryKey: ['drive', userID] });
      void navigate({ to: '/notes/$noteId', params: { noteId: created.id } });
    },
    onError: (error) => {
      setCreateError(error instanceof APIError ? error.message : 'Could not create a new note.');
    },
  });

  const sidebar = (
    <div className="notes-sidebar">
      {canWrite && <button
        type="button"
        className="primary-button notes-new-button"
        disabled={createNote.isPending || indexing}
        data-testid="new-note-button"
        onClick={() => createNote.mutate()}
      >
        <Plus size={16} aria-hidden="true" />
        {createNote.isPending ? 'Creating…' : 'New note'}
      </button>}
      {readOnly && <p role="status">This Workspace is read-only.</p>}

      {createError && <p className="drive-error" role="alert">{createError}</p>}

      <label className="filter-field">
        <Search aria-hidden="true" size={16} />
        <input
          id="pillar-filter"
          data-testid="pillar-filter"
          type="search"
          placeholder="Filter notes"
          aria-label="Filter Notes"
          value={filter}
          onChange={(event) => setFilter(event.currentTarget.value)}
        />
      </label>

      {indexing && <p className="drive-tree-status" role="status">Indexing notes…</p>}

      {folders.length > 0 && (
        <div className="notes-folder-header">
          <Folder size={15} aria-hidden="true" />
          <span><bdi>{folders[0]!.name}</bdi></span>
        </div>
      )}

      <nav aria-label="Notes list" className="notes-list-nav">
        {notesQuery.isPending && !indexing && <p className="drive-tree-status">Loading notes…</p>}
        {notesQuery.isError && !indexing && (
          <div className="notes-sidebar-error">
            <p className="drive-tree-status" role="status">Could not load notes.</p>
            <button type="button" className="secondary-button" onClick={() => void notesQuery.refetch()}>
              Try again
            </button>
          </div>
        )}
        {visibleNotes.length > 0 && (
          <ul className="notes-list" data-testid="notes-list">
            {visibleNotes.map((note) => {
              const subtitle = note.rel_path && note.rel_path.includes('/')
                ? note.rel_path.slice(0, note.rel_path.lastIndexOf('/'))
                : '';
              return (
                <li key={note.id}>
                  <Link
                    to="/notes/$noteId"
                    params={{ noteId: note.id }}
                    className="notes-list-link"
                    activeProps={{ 'aria-current': 'page' }}
                  >
                    <FileText size={15} aria-hidden="true" />
                    <span className="notes-list-text">
                      <bdi>{note.title}</bdi>
                      {subtitle && <small><bdi>{subtitle}</bdi></small>}
                    </span>
                  </Link>
                </li>
              );
            })}
          </ul>
        )}
        {notesQuery.data && visibleNotes.length === 0 && (
          <p className="filter-empty" role="status">
            {normalizedFilter ? 'No matching notes' : 'No notes yet'}
          </p>
        )}
        {notesQuery.hasNextPage && (
          <button
            type="button"
            className="secondary-button"
            disabled={notesQuery.isFetchingNextPage}
            onClick={() => void notesQuery.fetchNextPage()}
          >
            {notesQuery.isFetchingNextPage ? 'Loading…' : 'Load more'}
          </button>
        )}
      </nav>
    </div>
  );

  return (
    <PillarLayout pillar={notesPillar} sidebar={sidebar}>
      {noteID ? (
        <NoteEditorPane
          key={noteID}
          userID={userID}
          itemID={noteID}
          surface="notes"
          autoFocusTitle={justCreatedID === noteID}
          onTitleFocused={() => setJustCreatedID(null)}
        />
      ) : (
        <section className="work-surface pillar-surface" aria-label="Notes">
          <div className="empty-state">
            <span className="empty-icon"><BookOpen aria-hidden="true" size={26} strokeWidth={1.5} /></span>
            <h2>{readOnly
              ? (allNotes.length > 0 ? 'Select a note' : 'No registered Note Folders')
              : (allNotes.length > 0 ? 'Select a note or start a new one' : 'Capture your first note')}</h2>
            <p>
              {readOnly
                ? 'Open Markdown files as previews in Drive.'
                : allNotes.length > 0
                ? 'Choose a note from the sidebar, or create a new Markdown note right away.'
                : 'Notes live as plain Markdown files in your Notes folder.'}
            </p>
            {canWrite && <button
              type="button"
              className="primary-button"
              disabled={createNote.isPending || indexing}
              onClick={() => createNote.mutate()}
            >
              <Plus size={16} aria-hidden="true" />
              New note
            </button>}
          </div>
        </section>
      )}
      <Outlet />
    </PillarLayout>
  );
}
