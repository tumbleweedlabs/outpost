import { useRef, useState } from 'react';
import { Dialog } from '../components/ui/dialog';
import { useListing } from '../drive/listing';
import { DriveFolderPicker } from '../drive/organize';
import { useDriveUploads } from '../drive/uploads';
import { useNoteFolders } from '../notes/api';
import { NoteFolderManager } from '../notes/folders';
import { NotesViewControls, useNotesPreferences } from '../notes/preferences';
import { TemplateSelect } from '../notes/templates';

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
      <NoteTemplateSettings userID={userID} />
    </>
  );
}

const folderLabels = { templates: 'Templates folder', daily: 'Daily Note folder' };

function NoteTemplateSettings({ userID }: { userID: string }) {
  const prefs = useNotesPreferences(userID);
  const folders = useNoteFolders(userID);
  const [picker, setPicker] = useState<keyof typeof folderLabels>();
  const firstControl = useRef<HTMLButtonElement>(null);

  function saveFolder(kind: keyof typeof folderLabels, id: string, onSuccess?: () => void) {
    prefs.save(kind === 'templates' ? { notes_templates_folder_id: id } : { notes_daily_folder_id: id }, { onSuccess });
  }

  return (
    <section className="settings-group" aria-labelledby="settings-note-templates">
      <h2 id="settings-note-templates">Templates and Daily Notes</h2>
      <div className="account-form">
        <NoteFolderPreference userID={userID} label={folderLabels.templates} folderID={prefs.templatesFolderID}
          defaultLabel="No folder selected" disabled={prefs.disabled} choose={() => setPicker('templates')} clear={() => saveFolder('templates', '')} />
        <NoteFolderPreference userID={userID} label={folderLabels.daily} folderID={prefs.dailyFolderID}
          defaultLabel="First registered Note Folder" disabled={prefs.disabled} choose={() => setPicker('daily')} clear={() => saveFolder('daily', '')} />
        {prefs.templatesFolderID && <TemplateSelect userID={userID} folderID={prefs.templatesFolderID} label="Daily Note starter"
          value={prefs.dailyTemplateID} emptyLabel="Blank note" disabled={prefs.disabled}
          onChange={(id) => prefs.save({ notes_daily_template_id: id })} />}
        {prefs.error && !picker && <p className="drive-error" role="alert">{prefs.error.message}</p>}
      </div>
      {picker && <Dialog title={'Choose ' + folderLabels[picker]} testID="note-template-folder-picker" variant="account"
        initialFocus={firstControl} close={() => { if (!prefs.disabled) setPicker(undefined); }}>
        <DriveFolderPicker userID={userID} pending={prefs.disabled} error={prefs.error?.message ?? ''} firstControl={firstControl}
          close={() => setPicker(undefined)} confirmLabel="Use this folder"
          invalidMessage={picker === 'daily' ? 'Choose a registered Note Folder or one of its subfolders.' : 'Choose a Drive folder.'}
          canSelect={(id, crumbs) => {
            if (!id) return false;
            if (picker === 'templates') return true;
            return folders.data?.some((folder) => crumbs.some((crumb) => crumb.id === folder.id)) ?? false;
          }}
          submit={async (id) => { if (id) saveFolder(picker, id, () => setPicker(undefined)); }} />
      </Dialog>}
    </section>
  );
}

function NoteFolderPreference({ userID, label, folderID, defaultLabel, disabled, choose, clear }: {
  userID: string; label: string; folderID?: string; defaultLabel: string;
  disabled: boolean; choose: () => void; clear: () => void;
}) {
  const listing = useListing(userID, folderID, false, undefined, Boolean(folderID));
  const path = listing.data?.pages[0]?.breadcrumbs?.map(({ name }) => name).join(' / ');
  const description = path || (listing.isPending ? 'Loading folder…' : 'Folder unavailable');
  return (
    <div>
      <p>{label} <span className="muted"><bdi>{folderID ? description : defaultLabel}</bdi></span></p>
      <div className="account-actions">
        <button className="secondary-button" type="button" disabled={disabled} onClick={choose}>Choose {label}</button>
        {folderID && <button className="secondary-button" aria-label={'Clear ' + label} type="button" disabled={disabled} onClick={clear}>Clear</button>}
      </div>
    </div>
  );
}
