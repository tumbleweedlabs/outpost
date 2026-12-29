import { useId } from 'react';
import { ActionError } from '../account/controls';
import {
  type MailAccount,
  type MailFolder,
  type MailFolderRole,
  type MailFolderRoleChoice,
  useMailFolderRoles,
  useMailFolders,
  useSetMailFolderRoles,
} from '../mail/api';
import './mail-folder-roles.css';

const ROLE_LABELS: Record<MailFolderRole['role'], string> = {
  sent: 'Sent',
  drafts: 'Drafts',
  archive: 'Archive',
  trash: 'Trash',
  spam: 'Spam',
  snoozed: 'Snoozed',
};

const AUTOMATIC = '__automatic__';
const NONE = '__none__';

function choiceValue(item: MailFolderRole): string {
  if (!item.overridden) return AUTOMATIC;
  return item.folder_id || NONE;
}

/**
 * Lets the User say which folder is Sent, Drafts, Archive, Trash, Spam and
 * Snoozed for one Mail Account when Outpost guessed wrong.
 */
export function MailFolderRoles({ userID, account }: { userID: string; account: MailAccount }) {
  const headingID = useId();
  const roles = useMailFolderRoles(userID, account.id);
  const folders = useMailFolders(userID);
  const save = useSetMailFolderRoles(userID, account.id);

  const accountFolders = (folders.data ?? []).filter((f) => f.account_id === account.id);
  const choosable = accountFolders
    .filter((f) => f.selectable && f.role !== 'inbox')
    .sort((a, b) =>
      a.imap_name.localeCompare(b.imap_name, undefined, { sensitivity: 'base', numeric: true }),
    );
  const byID = new Map<string, MailFolder>(accountFolders.map((f) => [f.id, f]));
  const folderName = (id?: string) => (id ? byID.get(id)?.imap_name : undefined);

  function change(role: MailFolderRole['role'], value: string) {
    const current = roles.data ?? [];
    const overrides: MailFolderRoleChoice[] = [];
    for (const item of current) {
      const next = item.role === role ? value : choiceValue(item);
      if (next === AUTOMATIC) continue;
      overrides.push({ role: item.role, folder_id: next === NONE ? '' : next });
    }
    save.mutate(overrides);
  }

  return (
    <details className="mail-advanced-disclosure mail-folder-roles">
      <summary id={headingID}>Folder roles</summary>
      <div className="mail-folder-roles-body">
        <p className="muted">
          Outpost finds these folders from the server, then from their names. Pick a different one
          if it guessed wrong.
        </p>
        {roles.isPending || folders.isPending ? (
          <p className="muted" role="status">
            Loading folders…
          </p>
        ) : roles.isError ? (
          <ActionError error={roles.error} />
        ) : accountFolders.length === 0 ? (
          <p className="muted">Folders show here after the first sync.</p>
        ) : (
          <fieldset
            className="mail-folder-roles-grid"
            disabled={save.isPending}
            aria-labelledby={headingID}
          >
            {roles.data.map((item) => {
              const detected = folderName(item.detected_folder_id);
              return (
                <label key={item.role} className="mail-folder-role">
                  <span>{ROLE_LABELS[item.role]}</span>
                  <select
                    value={choiceValue(item)}
                    onChange={(e) => change(item.role, e.currentTarget.value)}
                  >
                    <option value={AUTOMATIC}>Automatic ({detected ?? 'none found'})</option>
                    <option value={NONE}>No folder</option>
                    {choosable.map((f) => (
                      <option key={f.id} value={f.id}>
                        {f.imap_name}
                      </option>
                    ))}
                  </select>
                </label>
              );
            })}
          </fieldset>
        )}
        <ActionError error={save.error} />
      </div>
    </details>
  );
}
