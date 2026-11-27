import { useDriveUploads } from '../drive/uploads';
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
    </>
  );
}
