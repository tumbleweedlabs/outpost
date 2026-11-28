import { useQuery } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import { apiClient } from '../api/client';
import { requireData } from '../api/result';
import { Dialog } from '../components/ui/dialog';
import { useListing } from '../drive/listing';
import { DriveFolderPicker } from '../drive/organize';
import { useDriveUploads } from '../drive/uploads';
import type { AttachmentDestination, AttachmentSyntax } from '../notes/attachment-api';
import { useNoteFolders } from '../notes/api';
import { NoteFolderManager } from '../notes/folders';
import { NotesViewControls, useNotesPreferences } from '../notes/preferences';
import { TemplateSelect } from '../notes/templates';

export function NotesSettings({ userID }: { userID: string }) {
  const { canWrite } = useDriveUploads();
  const prefs = useNotesPreferences(userID);
  const links = useNotesPreferences(userID);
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
      <section className="settings-group" aria-labelledby="settings-note-links">
        <h2 id="settings-note-links">Links</h2>
        <label className="check-field">
          <input type="checkbox" checked={links.autoUpdateLinks} disabled={links.disabled}
            onChange={(event) => links.save({ notes_auto_update_links: event.currentTarget.checked })} />
          Auto-update internal links on rename/move
        </label>
        {links.error && <p className="drive-error" role="alert">{links.error.message}</p>}
      </section>
      <NoteTemplateSettings userID={userID} />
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
