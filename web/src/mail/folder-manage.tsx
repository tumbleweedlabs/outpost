import { useEffect, useId, useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { Folder, FolderPlus } from 'lucide-react';
import { newIdempotencyKey } from '../api/idempotency';
import type { MailFolder } from './api';
import { folderIcon, folderLabel } from './folder-tree';
import {
  useCreateMailFolder,
  useDeleteMailFolder,
  useEmptyMailFolder,
  useRenameMailFolder,
} from './folder-manage-api';
import './folder-manage.css';

/** The drag type message rows carry; the rows themselves stay in page state. */
export const MAIL_ROWS_DRAG_TYPE = 'application/x-outpost-mail-rows';

/**
 * Whether Outpost lets the User rename or delete a folder. Inbox, the
 * folders holding a role, and folders that hold one of those stay put; the
 * server checks the same and answers 409 folder_protected.
 */
export function folderIsProtected(folder: MailFolder, all: MailFolder[]): boolean {
  if (folder.imap_name.toUpperCase() === 'INBOX' || folder.role || folder.detected_role) return true;
  if (!folder.delimiter) return false;
  const prefix = folder.imap_name + folder.delimiter;
  return all.some(
    (f) => f.account_id === folder.account_id && f.imap_name.startsWith(prefix) && (f.role || f.detected_role),
  );
}

/** Where a path of folders reads as "Parent / Child" in the picker. */
function folderPath(folder: MailFolder, byID: Map<string, MailFolder>): string {
  const parts = [folderLabel(folder)];
  let cur = folder.parent_id ? byID.get(folder.parent_id) : undefined;
  const seen = new Set<string>();
  while (cur && !seen.has(cur.id) && !cur.role) {
    seen.add(cur.id);
    parts.unshift(folderLabel(cur));
    cur = cur.parent_id ? byID.get(cur.parent_id) : undefined;
  }
  return parts.join(' / ');
}

function useModal(onClose: () => void) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current;
    if (dialog && !dialog.open) dialog.showModal();
  }, []);
  return { ref, onClose, closedby: 'any' } as const;
}

export type FolderDialogState =
  | { kind: 'create'; accountID: string; parent?: MailFolder }
  | { kind: 'rename'; folder: MailFolder }
  | { kind: 'delete'; folder: MailFolder }
  | { kind: 'empty'; folder: MailFolder };

/** New folder, Rename, Delete and Empty Drafts/Trash/Spam, one dialog at a time. */
export function FolderDialog({
  userID,
  state,
  folders,
  draftsAccountCounts,
  onEmptied,
  onClose,
}: {
  userID: string;
  state: FolderDialogState;
  folders?: MailFolder[];
  draftsAccountCounts?: Record<string, number>;
  onEmptied?: (folder: MailFolder) => void;
  onClose: () => void;
}) {
  if (state.kind === 'delete') return <DeleteFolderDialog userID={userID} folder={state.folder} onClose={onClose} />;
  if (state.kind === 'empty') {
    const current = folders?.find((f) => f.id === state.folder.id) ?? state.folder;
    const draftCount = current.role === 'drafts' ? (draftsAccountCounts?.[current.account_id] ?? current.total_count) : undefined;
    return <EmptyFolderDialog userID={userID} folder={current} draftCount={draftCount} onEmptied={onEmptied} onClose={onClose} />;
  }
  return <NameFolderDialog userID={userID} state={state} onClose={onClose} />;
}

function NameFolderDialog({
  userID,
  state,
  onClose,
}: {
  userID: string;
  state: Exclude<FolderDialogState, { kind: 'delete' | 'empty' }>;
  onClose: () => void;
}) {
  const modal = useModal(onClose);
  const titleID = useId();
  const errorID = useId();
  const create = useCreateMailFolder(userID);
  const rename = useRenameMailFolder(userID);
  const retryKey = useRef(newIdempotencyKey());
  const [name, setName] = useState(state.kind === 'rename' ? state.folder.display_name : '');
  const mutation = state.kind === 'create' ? create : rename;
  const title =
    state.kind === 'rename'
      ? `Rename “${folderLabel(state.folder)}”`
      : state.parent
        ? `New folder in “${folderLabel(state.parent)}”`
        : 'New folder';

  function submit(event: FormEvent) {
    event.preventDefault();
    const trimmed = name.trim();
    if (!trimmed || mutation.isPending) return;
    const done = { onSuccess: () => modal.ref.current?.close() };
    if (state.kind === 'create') {
      create.mutate({ accountID: state.accountID, name: trimmed, parentFolderID: state.parent?.id, retryKey: retryKey.current }, done);
    } else {
      rename.mutate({ id: state.folder.id, name: trimmed }, done);
    }
  }

  return (
    <dialog {...modal} className="mail-folder-dialog" aria-labelledby={titleID} data-testid="mail-folder-dialog">
      <form onSubmit={submit}>
        <h1 id={titleID}>{title}</h1>
        <label className="mail-folder-dialog-field">
          <span>Folder name</span>
          <input
            type="text"
            value={name}
            autoFocus
            required
            maxLength={200}
            readOnly={mutation.isPending}
            aria-invalid={mutation.isError || undefined}
            aria-describedby={mutation.isError ? errorID : undefined}
            onChange={(e) => {
              // The name being saved stays as sent until the server answers.
              if (mutation.isPending) return;
              setName(e.target.value);
              if (state.kind === 'create') retryKey.current = newIdempotencyKey();
              mutation.reset();
            }}
          />
        </label>
        {mutation.isError && (
          <p id={errorID} className="mail-folder-dialog-error" role="alert">
            {mutation.error.message}
          </p>
        )}
        <div className="mail-folder-dialog-actions">
          <button type="button" className="secondary-button" onClick={() => modal.ref.current?.close()}>
            Cancel
          </button>
          <button type="submit" className="primary-button" disabled={!name.trim() || mutation.isPending}>
            {mutation.isPending ? 'Saving…' : state.kind === 'create' ? 'Create' : 'Rename'}
          </button>
        </div>
      </form>
    </dialog>
  );
}

function DeleteFolderDialog({ userID, folder, onClose }: { userID: string; folder: MailFolder; onClose: () => void }) {
  const modal = useModal(onClose);
  const titleID = useId();
  const del = useDeleteMailFolder(userID);
  const count = folder.total_count;
  const hasMail = count > 0;
  return (
    <dialog {...modal} className="mail-folder-dialog" aria-labelledby={titleID} data-testid="mail-folder-dialog" role="alertdialog">
      <h1 id={titleID}>Delete “{folderLabel(folder)}”?</h1>
      {hasMail ? (
        <p>
          This folder has {count === 1 ? '1 message' : `${count} messages`}. Move {count === 1 ? 'it' : 'them'} to
          another folder or Trash first, so no mail is deleted with the folder.
        </p>
      ) : (
        <p>The empty folder is deleted from the mail server too.</p>
      )}
      {del.isError && (
        <p className="mail-folder-dialog-error" role="alert">
          {del.error.message}
        </p>
      )}
      <div className="mail-folder-dialog-actions">
        <button type="button" className="secondary-button" autoFocus onClick={() => modal.ref.current?.close()}>
          {hasMail ? 'Close' : 'Cancel'}
        </button>
        {!hasMail && (
          <button
            type="button"
            className="primary-button mail-folder-danger"
            disabled={del.isPending}
            onClick={() => del.mutate(folder.id, { onSuccess: () => modal.ref.current?.close() })}
          >
            {del.isPending ? 'Deleting…' : 'Delete folder'}
          </button>
        )}
      </div>
    </dialog>
  );
}

function EmptyFolderDialog({
  userID,
  folder,
  draftCount,
  onEmptied,
  onClose,
}: {
  userID: string;
  folder: MailFolder;
  draftCount?: number;
  onEmptied?: (folder: MailFolder) => void;
  onClose: () => void;
}) {
  const modal = useModal(onClose);
  const titleID = useId();
  const empty = useEmptyMailFolder(userID, onEmptied);
  const isDrafts = folder.role === 'drafts';
  const roleLabel = folder.role === 'spam' ? 'Spam' : isDrafts ? 'Drafts' : 'Trash';
  const actionLabel = `Empty ${roleLabel}`;
  const count = isDrafts ? (draftCount ?? folder.total_count) : folder.total_count;
  const isEmpty = count === 0;
  return (
    <dialog
      {...modal}
      closedby={empty.isPending ? 'none' : 'any'}
      onCancel={(event) => {
        if (empty.isPending) event.preventDefault();
      }}
      className="mail-folder-dialog"
      aria-labelledby={titleID}
      data-testid="mail-folder-dialog"
      role="alertdialog"
    >
      <h1 id={titleID}>{actionLabel}?</h1>
      {isEmpty ? (
        <p>{roleLabel} is already empty.</p>
      ) : isDrafts ? (
        <p>
          Permanently discard {count === 1 ? '1 draft' : `all ${count} drafts`} in Drafts? This can’t be undone.
        </p>
      ) : (
        <p>
          Permanently delete {count === 1 ? '1 message' : `all ${count} messages`} in {roleLabel}? This can’t be undone.
        </p>
      )}
      {empty.isError && (
        <p className="mail-folder-dialog-error" role="alert">
          {empty.error.message}
        </p>
      )}
      <div className="mail-folder-dialog-actions">
        <button type="button" className="secondary-button" autoFocus disabled={empty.isPending} onClick={() => modal.ref.current?.close()}>
          {isEmpty ? 'Close' : 'Cancel'}
        </button>
        {!isEmpty && (
          <button
            type="button"
            className="primary-button mail-folder-danger"
            disabled={empty.isPending}
            onClick={() =>
              empty.mutate(folder.id, {
                onSuccess: () => modal.ref.current?.close(),
              })
            }
          >
            {empty.isPending ? 'Emptying…' : actionLabel}
          </button>
        )}
      </div>
    </dialog>
  );
}

/** Folders mail can't be moved into by hand: Drafts and Sent hold the User's own mail, and Snoozed takes mail only through Snooze, which sets when it comes back. */
const NOT_MOVE_TARGETS = new Set(['drafts', 'sent', 'snoozed']);

/** How many recently used folders lead the list. */
const RECENT_LIMIT = 4;

function recentKey(userID: string) {
  return `outpost.mail.recent-move-folders.${userID}`;
}

/** The folders the User moved mail to last, newest first. */
// System folders (Inbox, Archive, ...) come before the User's own.
const SYSTEM_ORDER = ['inbox', 'archive', 'sent', 'drafts', 'junk', 'spam', 'trash'];
function systemRank(role?: string | null): number {
  if (!role) return SYSTEM_ORDER.length + 1;
  const i = SYSTEM_ORDER.indexOf(role);
  return i < 0 ? SYSTEM_ORDER.length : i;
}

function readRecentFolders(userID: string): string[] {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(recentKey(userID)) ?? '[]');
    return Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string') : [];
  } catch {
    return [];
  }
}

function rememberRecentFolder(userID: string, folderID: string) {
  try {
    const ids = [folderID, ...readRecentFolders(userID).filter((id) => id !== folderID)].slice(0, 20);
    localStorage.setItem(recentKey(userID), JSON.stringify(ids));
  } catch {
    // Browser storage is a convenience; the picker still works without it.
  }
}

type PickerOption =
  | { kind: 'folder'; key: string; folder: MailFolder; path: string; recent: boolean }
  | { kind: 'new'; key: string };

/**
 * The V picker: type to filter the account's folders, arrow keys to choose,
 * Enter to move. The folders used last come first; New folder… at the bottom
 * makes a folder and moves the mail into it. Messages only move within their
 * own account.
 */
export function MoveFolderPicker({
  userID,
  folders,
  accountIDs,
  count,
  excludeFolderID,
  excludeRole,
  onMove,
  onClose,
}: {
  userID: string;
  folders: MailFolder[];
  /** The accounts the messages being moved belong to. */
  accountIDs: string[];
  count: number;
  /** The folder the messages are in now. */
  excludeFolderID?: string;
  /** The role of the folder every message is in now, as in All Inboxes. */
  excludeRole?: string;
  onMove: (folder: MailFolder) => void;
  onClose: () => void;
}) {
  const modal = useModal(onClose);
  const titleID = useId();
  const listID = useId();
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const [naming, setNaming] = useState<string | null>(null);
  const oneAccount = accountIDs.length === 1 ? accountIDs[0] : undefined;
  const recentIDs = useMemo(() => readRecentFolders(userID), [userID]);

  const options = useMemo((): PickerOption[] => {
    const byID = new Map(folders.map((f) => [f.id, f]));
    const q = query.trim().toLocaleLowerCase();
    const rank = (id: string) => {
      const i = recentIDs.indexOf(id);
      return i < 0 ? Infinity : i;
    };
    const matches = folders
      .filter((f) =>
        f.account_id === oneAccount &&
        f.selectable &&
        f.id !== excludeFolderID &&
        !(f.role && (NOT_MOVE_TARGETS.has(f.role) || f.role === excludeRole)))
      .map((f) => ({ folder: f, path: folderPath(f, byID) }))
      .filter((o) => !q || o.path.toLocaleLowerCase().includes(q));
    const recent = matches
      .filter((o) => rank(o.folder.id) < Infinity)
      .sort((a, b) => rank(a.folder.id) - rank(b.folder.id))
      .slice(0, RECENT_LIMIT);
    const recentSet = new Set(recent.map((o) => o.folder.id));
    const rest = matches
      .filter((o) => !recentSet.has(o.folder.id))
      .sort((a, b) =>
        systemRank(a.folder.role) - systemRank(b.folder.role)
        || a.path.localeCompare(b.path, undefined, { sensitivity: 'base', numeric: true }));
    return [
      ...recent.map((o) => ({ kind: 'folder' as const, key: o.folder.id, ...o, recent: true })),
      ...rest.map((o) => ({ kind: 'folder' as const, key: o.folder.id, ...o, recent: false })),
      { kind: 'new' as const, key: 'new' },
    ];
  }, [folders, oneAccount, excludeFolderID, excludeRole, query, recentIDs]);

  const activeIndex = Math.min(active, options.length - 1);
  const activeOption = options[activeIndex];
  const optionID = (o: PickerOption) => `${listID}-${o.key}`;
  const recentOptions = options.filter((o) => o.kind === 'folder' && o.recent);
  const otherOptions = options.filter((o) => o.kind === 'folder' && !o.recent);
  const folderMatches = recentOptions.length + otherOptions.length;

  function choose(folder: MailFolder) {
    rememberRecentFolder(userID, folder.id);
    modal.ref.current?.close();
    onMove(folder);
  }

  function pick(option: PickerOption) {
    if (option.kind === 'new') setNaming(query.trim());
    else choose(option.folder);
  }

  function onKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      setActive((i) => Math.min(i + 1, options.length - 1));
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      setActive((i) => Math.max(i - 1, 0));
    } else if (event.key === 'Home' && event.ctrlKey) {
      event.preventDefault();
      setActive(0);
    } else if (event.key === 'End' && event.ctrlKey) {
      event.preventDefault();
      setActive(options.length - 1);
    } else if (event.key === 'Enter') {
      event.preventDefault();
      if (activeOption) pick(activeOption);
    }
  }

  useEffect(() => {
    if (!activeOption || naming !== null) return;
    document.getElementById(optionID(activeOption))?.scrollIntoView({ block: 'nearest' });
  });

  function renderOption(o: PickerOption) {
    const index = options.indexOf(o);
    const Icon = o.kind === 'new' ? FolderPlus : o.folder.role ? folderIcon(o.folder.role) : Folder;
    return (
      <li
        key={o.key}
        id={optionID(o)}
        role="option"
        aria-selected={index === activeIndex}
        data-new-folder={o.kind === 'new' || undefined}
        onMouseMove={() => setActive(index)}
        onClick={() => pick(o)}
      >
        <Icon size={15} aria-hidden="true" />
        <span>{o.kind === 'new' ? (query.trim() ? `New folder “${query.trim()}”…` : 'New folder…') : o.path}</span>
      </li>
    );
  }

  const title = count === 1 ? 'Move to folder' : `Move ${count} selected to folder`;

  return (
    <dialog {...modal} className="mail-folder-dialog mail-move-picker" aria-labelledby={titleID} data-testid="mail-move-picker">
      {!oneAccount ? (
        <>
          <h1 id={titleID}>{title}</h1>
          <p role="alert">
            These messages are in different Mail Accounts. Messages move only within their own account, so select
            messages from one account.
          </p>
          <div className="mail-folder-dialog-actions">
            <button type="button" className="secondary-button" autoFocus onClick={() => modal.ref.current?.close()}>
              Close
            </button>
          </div>
        </>
      ) : naming !== null ? (
        <NewFolderAndMove
          userID={userID}
          accountID={oneAccount}
          titleID={titleID}
          count={count}
          initialName={naming}
          onBack={() => setNaming(null)}
          onCreated={choose}
        />
      ) : (
        <>
          <h1 id={titleID}>{title}</h1>
          <input
            type="text"
            className="mail-move-picker-input"
            role="combobox"
            aria-label="Folder"
            aria-expanded="true"
            aria-controls={listID}
            aria-autocomplete="list"
            aria-activedescendant={activeOption ? optionID(activeOption) : undefined}
            placeholder="Type a folder name"
            autoFocus
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setActive(0);
            }}
            onKeyDown={onKeyDown}
          />
          {folderMatches === 0 && (
            <p className="mail-move-picker-empty" role="status">
              No folder matches.
            </p>
          )}
          <div id={listID} role="listbox" aria-label="Folders" className="mail-move-picker-list">
            {recentOptions.length > 0 && (
              <ul role="group" aria-labelledby={`${listID}-recent`}>
                <li role="presentation" id={`${listID}-recent`} className="mail-move-picker-heading">Recent</li>
                {recentOptions.map(renderOption)}
              </ul>
            )}
            {otherOptions.length > 0 && (
              <ul role="group" aria-labelledby={`${listID}-all`}>
                {recentOptions.length > 0 && (
                  <li role="presentation" id={`${listID}-all`} className="mail-move-picker-heading">Other folders</li>
                )}
                {otherOptions.map(renderOption)}
              </ul>
            )}
            <ul role="group" aria-label="New folder" className="mail-move-picker-new">
              {renderOption(options[options.length - 1]!)}
            </ul>
          </div>
        </>
      )}
    </dialog>
  );
}

/** New folder… in the picker: name it, and the mail moves there once it exists. */
function NewFolderAndMove({
  userID,
  accountID,
  titleID,
  count,
  initialName,
  onBack,
  onCreated,
}: {
  userID: string;
  accountID: string;
  titleID: string;
  count: number;
  initialName: string;
  onBack: () => void;
  onCreated: (folder: MailFolder) => void;
}) {
  const errorID = useId();
  const create = useCreateMailFolder(userID);
  const retryKey = useRef(newIdempotencyKey());
  const [name, setName] = useState(initialName);

  function submit(event: FormEvent) {
    event.preventDefault();
    const trimmed = name.trim();
    if (!trimmed || create.isPending) return;
    create.mutate({ accountID, name: trimmed, retryKey: retryKey.current }, { onSuccess: onCreated });
  }

  return (
    <form onSubmit={submit}>
      <h1 id={titleID}>{count === 1 ? 'Move to a new folder' : `Move ${count} selected to a new folder`}</h1>
      <label className="mail-folder-dialog-field">
        <span>Folder name</span>
        <input
          type="text"
          value={name}
          autoFocus
          required
          maxLength={200}
          readOnly={create.isPending}
          aria-invalid={create.isError || undefined}
          aria-describedby={create.isError ? errorID : undefined}
          onChange={(e) => {
            if (create.isPending) return;
            setName(e.target.value);
            retryKey.current = newIdempotencyKey();
            create.reset();
          }}
        />
      </label>
      {create.isError && (
        <p id={errorID} className="mail-folder-dialog-error" role="alert">
          {create.error.message}
        </p>
      )}
      <div className="mail-folder-dialog-actions">
        <button type="button" className="secondary-button" disabled={create.isPending} onClick={onBack}>
          Back
        </button>
        <button type="submit" className="primary-button" disabled={!name.trim() || create.isPending}>
          {create.isPending ? 'Creating…' : 'Create and move'}
        </button>
      </div>
    </form>
  );
}
