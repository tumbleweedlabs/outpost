import { useMutation, useQueryClient } from '@tanstack/react-query';
import { ArrowDown, ArrowUp, FolderPlus, X } from 'lucide-react';
import { useLayoutEffect, useRef, useState } from 'react';
import { apiClient } from '../api/client';
import { checkResponse } from '../api/result';
import { Dialog } from '../components/ui/dialog';
import { DriveFolderPicker } from '../drive/organize';
import { useNoteFolders, type NoteFolder } from './api';

export function AddNoteFolderDialog({ userID, folders, close }: {
  userID: string; folders: readonly NoteFolder[]; close: () => void;
}) {
  const firstControl = useRef<HTMLButtonElement>(null);
  const queryClient = useQueryClient();
  const add = useMutation({
    mutationFn: async (id: string) => {
      checkResponse(await apiClient.PUT('/api/v1/notes/folders/{id}', { params: { path: { id } } }));
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ['notes', userID] });
      close();
    },
  });
  return (
    <Dialog title="Add Note Folder" testID="notes-folder-picker" variant="account" initialFocus={firstControl}
      close={() => { if (!add.isPending) close(); }}>
      <DriveFolderPicker userID={userID} pending={add.isPending} error={add.error?.message ?? ''}
        firstControl={firstControl} close={close} confirmLabel="Register this folder"
        invalidMessage="Choose a Drive folder that does not overlap a registered Note Folder."
        canSelect={(folder, crumbs) => {
          if (!folder) return false;
          const path = crumbs.map(({ name }) => name).join('/');
          return !folders.some((existing) => existing.id === folder ||
            path.startsWith(existing.path + '/') || existing.path.startsWith(path + '/'));
        }}
        submit={async (id) => { if (id) add.mutate(id); }} />
    </Dialog>
  );
}

type Change = { folder: NoteFolder; position?: number };

export function NoteFolderManager({ userID, canRegister }: { userID: string; canRegister: boolean }) {
  const query = useNoteFolders(userID);
  const queryClient = useQueryClient();
  const [pickerOpen, setPickerOpen] = useState(false);
  const [announcement, setAnnouncement] = useState('');
  const addButton = useRef<HTMLButtonElement>(null);
  const heading = useRef<HTMLParagraphElement>(null);
  const focusAfterChange = useRef<HTMLElement | null>(null);
  const folders = query.data ?? [];
  const update = useMutation({
    mutationFn: async ({ folder, position }: Change) => {
      const params = { path: { id: folder.id } };
      if (position === undefined) {
        checkResponse(await apiClient.DELETE('/api/v1/notes/folders/{id}', { params }));
      } else {
        checkResponse(await apiClient.PATCH('/api/v1/notes/folders/{id}', { params, body: { position } }));
      }
    },
    onSuccess: async (_, { folder, position }) => {
      await queryClient.invalidateQueries({ queryKey: ['notes', userID] });
      setAnnouncement(position === undefined
        ? `${folder.name} removed from Notes. Its files are still in Drive.`
        : `${folder.name} moved to position ${position + 1}.`);
    },
    onError: () => { focusAfterChange.current = null; },
  });

  useLayoutEffect(() => {
    if (!focusAfterChange.current) return;
    if (document.activeElement === document.body) {
      const previouslyFocused = focusAfterChange.current;
      (previouslyFocused.isConnected ? previouslyFocused : addButton.current ?? heading.current)?.focus();
    }
    focusAfterChange.current = null;
  }, [query.data]);

  function change(folder: NoteFolder, button: HTMLButtonElement, position?: number) {
    if (update.isPending) return;
    focusAfterChange.current = button;
    setAnnouncement('');
    update.mutate({ folder, position });
  }

  return (
    <div className="notes-folder-manager">
      <p className="muted" tabIndex={-1} ref={heading}>Removing a registration keeps its files in Drive.</p>
      {query.isPending && <p>Loading Note Folders…</p>}
      {query.isError && <button type="button" className="secondary-button" onClick={() => void query.refetch()}>
        Retry loading Note Folders
      </button>}
      {query.isSuccess && folders.length === 0 && <p>No Note Folders registered.</p>}
      {folders.length > 0 && (
        <ol className="notes-registrations" aria-label="Registered Note Folders">
          {folders.map((folder, index) => (
            <li key={folder.id}>
              <span><bdi>{folder.path}</bdi></span>
              <div className="notes-row-actions">
                <button type="button" className="icon-button" aria-label={`Move ${folder.name} up`}
                  aria-disabled={index === 0 || update.isPending}
                  onClick={(event) => { if (index > 0) change(folder, event.currentTarget, index - 1); }}>
                  <ArrowUp size={16} aria-hidden="true" />
                </button>
                <button type="button" className="icon-button" aria-label={`Move ${folder.name} down`}
                  aria-disabled={index === folders.length - 1 || update.isPending}
                  onClick={(event) => { if (index < folders.length - 1) change(folder, event.currentTarget, index + 1); }}>
                  <ArrowDown size={16} aria-hidden="true" />
                </button>
                <button type="button" className="icon-button" aria-label={`Unregister ${folder.name}`}
                  aria-disabled={update.isPending}
                  onClick={(event) => change(folder, event.currentTarget)}>
                  <X size={16} aria-hidden="true" />
                </button>
              </div>
            </li>
          ))}
        </ol>
      )}
      {canRegister && <button ref={addButton} type="button" className="secondary-button" disabled={!query.isSuccess || update.isPending}
        onClick={() => setPickerOpen(true)}>
        <FolderPlus size={16} aria-hidden="true" />Add Note Folder
      </button>}
      <p className="sr-only" role="status">{announcement}</p>
      {update.error && <p className="drive-error" role="alert">{update.error.message}</p>}
      {pickerOpen && <AddNoteFolderDialog userID={userID} folders={folders} close={() => setPickerOpen(false)} />}
    </div>
  );
}
