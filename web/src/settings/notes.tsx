import { useQuery } from '@tanstack/react-query';
import { useId, useRef, useState, type ReactNode } from 'react';
import { apiClient } from '../api/client';
import { requireDriveData } from '../realtime/drive-seq';
import { Dialog } from '../components/ui/dialog';
import { SettingName, SwitchRow } from '../components/ui/switch-row';
import { useListing } from '../drive/listing';
import { DriveFolderPicker } from '../drive/folder-picker';
import type { AttachmentDestination, AttachmentSyntax } from '../notes/attachment-api';
import type { NotesEditorWidth, NotesLayout, NotesSort } from '../notes/api';
import { useNotesPreferences } from '../notes/preferences';
import '../drive/drive.css';
import '../notes/notes.css';
import './notes.css';

export function NotesSettings({ userID }: { userID: string }) {
  const prefs = useNotesPreferences(userID);
  const editor = useNotesPreferences(userID);
  const links = useNotesPreferences(userID);
  return (
    <>
      <p className="muted settings-help">
        Notes shows the Markdown files in the Notes folder in Drive. To add a folder, move it into
        Notes in Drive.
      </p>
      <section className="settings-group" aria-labelledby="settings-notes-view">
        <h2 id="settings-notes-view">Note list</h2>
        <div className="notes-settings-fields">
          <SelectField
            label="Sort notes"
            value={prefs.sort}
            disabled={prefs.disabled}
            saved={prefs.savedFor('notes_sort')}
            onChange={(value) => prefs.setSort(value as NotesSort)}
          >
            <option value="modified">Modified</option>
            <option value="name">Name</option>
            <option value="created">Created</option>
          </SelectField>
          <SelectField
            label="Notes layout"
            value={prefs.layout}
            disabled={prefs.disabled}
            saved={prefs.savedFor('notes_layout')}
            onChange={(value) => prefs.setLayout(value as NotesLayout)}
          >
            <option value="compact">Compact</option>
            <option value="comfortable">Comfortable</option>
          </SelectField>
        </div>
        {prefs.error && (
          <p className="drive-error" role="alert">
            {prefs.error.message}
          </p>
        )}
      </section>
      <section className="settings-group" aria-labelledby="settings-notes-editor">
        <h2 id="settings-notes-editor">Editor</h2>
        <div className="notes-settings-fields">
          <SelectField
            id="notes-editor-width"
            label="Editor width"
            value={editor.editorWidth}
            disabled={editor.disabled}
            saved={editor.savedFor('notes_editor_width')}
            onChange={(value) => editor.setEditorWidth(value as NotesEditorWidth)}
          >
            <option value="standard">Standard</option>
            <option value="wide">Wide</option>
            <option value="full">Full width</option>
          </SelectField>
        </div>
        {editor.error && (
          <p className="drive-error" role="alert">
            {editor.error.message}
          </p>
        )}
      </section>
      <AttachmentSettings userID={userID} />
      <section className="settings-group" aria-labelledby="settings-note-links">
        <h2 id="settings-note-links">Links</h2>
        <SwitchRow
          label="Update links when a note moves"
          description="When you rename or move a note, links to it in your other notes change to match."
          checked={links.autoUpdateLinks}
          disabled={!links.loaded}
          busy={links.disabled}
          saved={links.savedFor('notes_auto_update_links')}
          onChange={(on) => links.save({ notes_auto_update_links: on })}
        />
        {links.error && (
          <p className="drive-error" role="alert">
            {links.error.message}
          </p>
        )}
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
    queryFn: async ({ client, queryKey, signal }) =>
      requireDriveData(
        await apiClient.GET('/api/v1/drive/items/{id}', {
          params: { path: { id: folder_id! } },
          signal,
        }),
        { client, queryKey, signal },
      ),
  });

  function changeDestination(next: AttachmentDestination['location']) {
    if (next === 'custom') {
      setPicker(true);
    } else {
      void prefs.setAttachmentDestination({ location: next }).catch(() => {});
    }
  }

  return (
    <section className="settings-group" aria-labelledby="settings-notes-attachments">
      <h2 id="settings-notes-attachments">Pasted images and files</h2>
      <div className="notes-settings-fields">
        <SelectField
          label="Save to"
          value={location}
          disabled={prefs.disabled}
          saved={prefs.savedFor('notes_attachment_destination')}
          onChange={(value) => changeDestination(value as AttachmentDestination['location'])}
        >
          <option value="note_folder">An Attachments folder in the notes folder</option>
          <option value="same_folder">Next to the note</option>
          <option value="custom">A Drive folder you choose</option>
        </SelectField>
        <SelectField
          label="Link style"
          value={prefs.attachmentSyntax}
          disabled={prefs.disabled}
          saved={prefs.savedFor('notes_attachment_syntax')}
          onChange={(value) => prefs.setAttachmentSyntax(value as AttachmentSyntax)}
        >
          <option value="wiki">Obsidian style: ![[photo.png]]</option>
          <option value="markdown">Standard Markdown: ![](photo.png)</option>
        </SelectField>
      </div>
      {location === 'custom' && (
        <FolderRow
          label="Attachments folder"
          value={
            !folder_id
              ? 'All Files'
              : (custom.data?.path ?? (custom.isError ? 'Folder unavailable' : 'Loading folder…'))
          }
        >
          <button
            type="button"
            className="secondary-button"
            disabled={prefs.disabled}
            onClick={() => setPicker(true)}
            aria-label="Change attachments folder"
          >
            Change
          </button>
        </FolderRow>
      )}
      {!picker && prefs.error && (
        <p className="drive-error" role="alert">
          {prefs.error.message}
        </p>
      )}
      {picker && (
        <Dialog
          title="Choose attachment folder"
          testID="notes-attachment-folder"
          variant="account"
          initialFocus={cancel}
          close={() => {
            if (!prefs.attachmentPending) setPicker(false);
          }}
        >
          <DriveFolderPicker
            userID={userID}
            pending={prefs.attachmentPending}
            error={prefs.error?.message ?? ''}
            firstControl={cancel}
            close={() => setPicker(false)}
            confirmLabel="Use this folder"
            invalidMessage=""
            canSelect={() => true}
            submit={async (folder) => {
              try {
                await prefs.setAttachmentDestination({ location: 'custom', folder_id: folder });
                setPicker(false);
              } catch {
                // The preference mutation exposes the error inside the picker.
              }
            }}
          />
        </Dialog>
      )}
    </section>
  );
}

/** A labelled select whose "Saved" mark sits right after its name. */
function SelectField({
  id: containerID,
  label,
  value,
  disabled,
  saved,
  onChange,
  children,
}: {
  id?: string;
  label: string;
  value: string;
  disabled: boolean;
  saved: number;
  onChange: (value: string) => void;
  children: ReactNode;
}) {
  const controlID = useId();
  return (
    <div id={containerID} className="account-field">
      <SettingName htmlFor={controlID} saved={saved}>
        {label}
      </SettingName>
      <select
        id={controlID}
        value={value}
        disabled={disabled}
        onChange={(event) => onChange(event.currentTarget.value)}
      >
        {children}
      </select>
    </div>
  );
}

/** One folder setting as a row: its name and current folder on the left, its buttons on the right. */
function FolderRow({
  label,
  value,
  saved,
  children,
}: {
  label: string;
  value: string;
  saved?: number;
  children: ReactNode;
}) {
  return (
    <div className="notes-folder-row">
      <div className="notes-folder-row-text">
        <SettingName saved={saved}>{label}</SettingName>
        <bdi className="muted">{value}</bdi>
      </div>
      <div className="notes-folder-row-actions">{children}</div>
    </div>
  );
}

function NoteTemplateSettings({ userID }: { userID: string }) {
  const prefs = useNotesPreferences(userID);
  const [picker, setPicker] = useState(false);
  const firstControl = useRef<HTMLButtonElement>(null);

  function saveFolder(id: string, onSuccess?: () => void) {
    prefs.save({ notes_templates_folder_id: id }, { onSuccess });
  }

  return (
    <section className="settings-group" aria-labelledby="settings-note-templates">
      <h2 id="settings-note-templates">Templates</h2>
      <div className="notes-folder-rows">
        <NoteFolderPreference
          userID={userID}
          label="Templates folder"
          folderID={prefs.templatesFolderID}
          saved={prefs.savedFor('notes_templates_folder_id')}
          defaultLabel="No folder selected"
          disabled={prefs.disabled}
          choose={() => setPicker(true)}
          clear={() => saveFolder('')}
        />
      </div>
      {prefs.error && !picker && (
        <p className="drive-error" role="alert">
          {prefs.error.message}
        </p>
      )}
      {picker && (
        <Dialog
          title="Choose Templates folder"
          testID="note-template-folder-picker"
          variant="account"
          initialFocus={firstControl}
          close={() => {
            if (!prefs.disabled) setPicker(false);
          }}
        >
          <DriveFolderPicker
            userID={userID}
            pending={prefs.disabled}
            error={prefs.error?.message ?? ''}
            firstControl={firstControl}
            close={() => setPicker(false)}
            confirmLabel="Use this folder"
            invalidMessage="Choose a Drive folder."
            canSelect={(id) => Boolean(id)}
            submit={async (id) => {
              if (id) saveFolder(id, () => setPicker(false));
            }}
          />
        </Dialog>
      )}
    </section>
  );
}

function NoteFolderPreference({
  userID,
  label,
  folderID,
  defaultLabel,
  disabled,
  saved,
  choose,
  clear,
}: {
  userID: string;
  label: string;
  folderID?: string;
  defaultLabel: string;
  disabled: boolean;
  saved: number;
  choose: () => void;
  clear: () => void;
}) {
  const listing = useListing(userID, folderID, false, undefined, Boolean(folderID));
  const path = listing.data?.pages[0]?.breadcrumbs?.map(({ name }) => name).join(' / ');
  const description = path || (listing.isPending ? 'Loading folder…' : 'Folder unavailable');
  return (
    <FolderRow label={label} value={folderID ? description : defaultLabel} saved={saved}>
      {folderID && (
        <button
          className="secondary-button"
          aria-label={'Clear ' + label}
          type="button"
          disabled={disabled}
          onClick={clear}
        >
          Clear
        </button>
      )}
      <button
        className="secondary-button"
        type="button"
        aria-label={'Choose ' + label}
        disabled={disabled}
        onClick={choose}
      >
        Choose
      </button>
    </FolderRow>
  );
}
