import { useMutation } from '@tanstack/react-query';
import { CalendarDays, FolderPlus, Notebook, NotebookPen, Trash2 } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { apiClient } from '../api/client';
import { APIError, requireData } from '../api/result';
import type { NoteFolder } from './api';
import { NoteFolderTree, type FolderNavigation } from './navigation';

/**
 * The folders pane: All notes, Today, Scratchpad, the folder tree with note counts,
 * an inline New folder row, Tags, then Recently deleted. On narrow screens the same pane
 * opens from the folder picker at the top of the note list.
 */
export function NotesFolderPane({
  folders, nav, allSelected, totalCount, onAll, scratchpadSelected, onScratchpad, deletedSelected, onDeleted, today, todayPending, newFolderParent, onFolderCreated, tags, status,
}: {
  folders: readonly NoteFolder[];
  nav: FolderNavigation;
  allSelected: boolean;
  totalCount: number;
  onAll: () => void;
  scratchpadSelected: boolean;
  onScratchpad: () => void;
  deletedSelected: boolean;
  /** Shows Recently deleted; omitted until the Notes folder is known. */
  onDeleted?: () => void;
  today?: () => void;
  todayPending: boolean;
  /** Where New folder creates the folder; omitted when the Workspace is read-only. */
  newFolderParent?: NoteFolder;
  onFolderCreated: (folder: NoteFolder) => void;
  tags: ReactNode;
  status: ReactNode;
}) {
  return (
    <div className="notes-folders-pane" data-testid="notes-folders-pane">
      {status}
      <nav aria-label="Note Folders" className="notes-folders-nav">
        <ul className="notes-tree">
          <li>
            <div className="notes-tree-row" aria-current={allSelected || undefined}>
              <button type="button" className="notes-folder-button notes-folder-top" aria-current={allSelected || undefined} onClick={onAll}>
                <Notebook size={16} strokeWidth={1.5} aria-hidden="true" /><span>All notes</span>
                {totalCount > 0 && <span className="notes-count" aria-hidden="true">{totalCount}</span>}
              </button>
            </div>
          </li>
          {today && <li>
            <div className="notes-tree-row">
              <button type="button" className="notes-folder-button notes-folder-top" disabled={todayPending} onClick={today}>
                <CalendarDays size={16} strokeWidth={1.5} aria-hidden="true" /><span>Today</span>
              </button>
            </div>
          </li>}
          <li>
            <div className="notes-tree-row" aria-current={scratchpadSelected ? 'page' : undefined}>
              <button
                type="button"
                className="notes-folder-button notes-folder-top"
                data-testid="notes-nav-scratchpad"
                aria-current={scratchpadSelected ? 'page' : undefined}
                onClick={onScratchpad}
              >
                <NotebookPen size={16} strokeWidth={1.5} aria-hidden="true" /><span>Scratchpad</span>
              </button>
            </div>
          </li>
        </ul>
        {folders.length > 0 && <>
          <h2 className="notes-pane-heading">Folders</h2>
          <NoteFolderTree folders={folders} nav={nav} top />
        </>}
      </nav>
      {newFolderParent && <NewFolderRow parent={newFolderParent} onCreated={onFolderCreated} />}
      {tags}
      {onDeleted && <ul className="notes-tree notes-deleted-folder">
        <li>
          <div className="notes-tree-row" aria-current={deletedSelected || undefined}>
            <button type="button" className="notes-folder-button notes-folder-top" aria-current={deletedSelected || undefined} onClick={onDeleted}>
              <Trash2 size={16} strokeWidth={1.5} aria-hidden="true" /><span>Recently deleted</span>
            </button>
          </div>
        </li>
      </ul>}
    </div>
  );
}

function NewFolderRow({ parent, onCreated }: { parent: NoteFolder; onCreated: (folder: NoteFolder) => void }) {
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState('');
  const create = useMutation({
    mutationFn: async (value: string) => requireData(await apiClient.POST('/api/v1/drive/items/folders', {
      body: { name: value, parent_id: parent.id },
    })),
    onSuccess: (item) => {
      setEditing(false);
      setName('');
      onCreated({ id: item.id, name: item.name, path: item.path });
    },
  });
  if (!editing) {
    return (
      <button type="button" className="notes-new-folder" onClick={() => { create.reset(); setEditing(true); }}>
        <FolderPlus size={16} strokeWidth={1.5} aria-hidden="true" />New folder
      </button>
    );
  }
  return (
    <form className="notes-new-folder-form" onSubmit={(event) => {
      event.preventDefault();
      if (name.trim() && !create.isPending) create.mutate(name.trim());
    }}>
      <FolderPlus size={16} strokeWidth={1.5} aria-hidden="true" />
      <input autoFocus aria-label={`New folder name in ${parent.name}`} value={name} placeholder="Folder name"
        maxLength={255} disabled={create.isPending} aria-invalid={create.isError || undefined}
        onChange={(event) => { setName(event.currentTarget.value); if (create.isError) create.reset(); }}
        onBlur={() => { if (!name.trim() && !create.isPending) setEditing(false); }}
        onKeyDown={(event) => {
          if (event.key === 'Escape') {
            event.preventDefault();
            setEditing(false);
            setName('');
          }
        }} />
      {create.isError && <p className="notes-new-folder-error" role="alert">
        {create.error instanceof APIError ? create.error.message : 'Could not create the folder.'}
      </p>}
    </form>
  );
}
