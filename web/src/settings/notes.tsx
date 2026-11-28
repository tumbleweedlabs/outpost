import { useQuery } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import { apiClient } from '../api/client';
import { requireData } from '../api/result';
import { Dialog } from '../components/ui/dialog';
import { DriveFolderPicker } from '../drive/organize';
import { useDriveUploads } from '../drive/uploads';
import type { AttachmentDestination, AttachmentSyntax } from '../notes/attachment-api';
import { NoteFolderManager } from '../notes/folders';
import { NotesViewControls, useNotesPreferences } from '../notes/preferences';

export function NotesSettings({ userID }: { userID: string }) {
  const { canWrite } = useDriveUploads();
  const prefs = useNotesPreferences(userID);
  return (
    <>
      <section className="settings-group" aria-labelledby="settings-note-folders">
        <h2 id="settings-note-folders">Note Folders</h2>
        <NoteFolderManager userID={userID} canRegister={canWrite} />
      </section>
      <section className="settings-group" aria-labelledby="settings-notes-view">
        <h2 id="settings-notes-view">Navigation</h2>
        <NotesViewControls prefs={prefs} />
      </section>
      <section className="settings-group" aria-labelledby="settings-notes-attachments">
        <h2 id="settings-notes-attachments">Attachments</h2>
        <AttachmentSettings userID={userID} />
      </section>
    </>
  );
}


function AttachmentSettings({ userID }: { userID: string }) {
  const prefs = useNotesPreferences(userID);
  const [picker, setPicker] = useState(false);
  const cancel = useRef<HTMLButtonElement>(null);
  const { location, folder_id } = prefs.attachmentDestination;
  const custom = useQuery({
    queryKey: ['drive', userID, 'attachment-destination', folder_id],
    enabled: location === 'custom' && Boolean(folder_id),
    retry: false,
    queryFn: async ({ signal }) => requireData(await apiClient.GET('/api/v1/drive/items/{id}', {
      params: { path: { id: folder_id! } }, signal,
    })),
  });

  function changeDestination(next: AttachmentDestination['location']) {
    if (next === 'custom') {
      setPicker(true);
    } else {
      void prefs.setAttachmentDestination({ location: next }).catch(() => {});
    }
  }

  return (
    <>
      <div className="notes-view-controls">
        <label>Attachment destination
          <select value={location} disabled={prefs.disabled}
            onChange={(event) => changeDestination(event.currentTarget.value as AttachmentDestination['location'])}>
            <option value="note_folder">Attachments folder in the Note Folder</option>
            <option value="same_folder">Same folder as the current note</option>
            <option value="custom">Custom Drive folder</option>
          </select>
        </label>
        <label>Image link syntax
          <select value={prefs.attachmentSyntax} disabled={prefs.disabled}
            onChange={(event) => prefs.setAttachmentSyntax(event.currentTarget.value as AttachmentSyntax)}>
            <option value="wiki">Obsidian embed</option>
            <option value="markdown">Relative Markdown image</option>
          </select>
        </label>
      </div>
      {location === 'custom' && (
        <div className="notes-attachment-destination">
          <bdi>{!folder_id ? 'All Files' : custom.data?.path ?? (custom.isError ? 'Folder unavailable' : 'Loading folder…')}</bdi>
          <button type="button" className="secondary-button" disabled={prefs.disabled} onClick={() => setPicker(true)}>Change folder</button>
        </div>
      )}
      {!picker && prefs.error && <p className="drive-error" role="alert">{prefs.error.message}</p>}
      {picker && (
        <Dialog title="Choose attachment folder" testID="notes-attachment-folder" variant="account" initialFocus={cancel}
          close={() => { if (!prefs.attachmentPending) setPicker(false); }}>
          <DriveFolderPicker userID={userID} pending={prefs.attachmentPending} error={prefs.error?.message ?? ''}
            firstControl={cancel} close={() => setPicker(false)} confirmLabel="Use this folder" invalidMessage=""
            canSelect={() => true}
            submit={async (folder) => {
              try {
                await prefs.setAttachmentDestination({ location: 'custom', folder_id: folder });
                setPicker(false);
              } catch {
                // The preference mutation exposes the error inside the picker.
              }
            }} />
        </Dialog>
      )}
    </>
  );
}
