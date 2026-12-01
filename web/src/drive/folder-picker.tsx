import { useQueryClient } from '@tanstack/react-query';
import { ArrowLeft, ChevronRight, Folder, FolderPlus } from 'lucide-react';
import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { apiClient } from '../api/client';
import { APIError, requireData } from '../api/result';
import { Dialog } from '../components/ui/dialog';
import { useListing, type Breadcrumb, type Item } from './listing';
import './drive.css';

function errorMessage(reason: unknown) {
  return reason instanceof APIError || reason instanceof Error ? reason.message : 'That did not work. Try again.';
}

/**
 * Browses the Workspace's Drive folders and confirms one. It knows nothing
 * about what is being placed there: the caller decides which folders can be
 * chosen and what confirming does. It opens at initialFolder (the top of
 * Drive when that folder is gone), and allowCreate adds a New folder action
 * that creates a folder where the picker is and opens it.
 */
export function DriveFolderPicker({ userID, pending, error, confirmLabel, invalidMessage,
  initialFolder, allowCreate = false, canBrowse, canSelect, firstControl, close, submit }: {
  userID: string; pending: boolean; error: string; confirmLabel: string; invalidMessage: string;
  initialFolder?: string; allowCreate?: boolean;
  canBrowse?: (folder: Item) => boolean;
  canSelect: (folder: string | undefined, crumbs: Breadcrumb[]) => boolean;
  firstControl: React.RefObject<HTMLButtonElement | null>;
  close: () => void; submit: (folder?: string) => Promise<void>;
}) {
  const [folder, setFolder] = useState(initialFolder);
  const query = useListing(userID, folder, true);
  const crumbs = query.data?.pages[0]?.breadcrumbs ?? [];
  const folders = query.data?.pages.flatMap((page) => page.items ?? []) ?? [];
  const allowed = query.isSuccess && canSelect(folder, crumbs);
  const heading = useRef<HTMLHeadingElement>(null);
  const queryClient = useQueryClient();
  const [creating, setCreating] = useState(false);
  const [createPending, setCreatePending] = useState(false);
  const [createError, setCreateError] = useState('');
  const nameID = useId();
  const busy = pending || createPending;

  // A remembered folder that was deleted or moved to Trash falls back to
  // the top of Drive.
  const missing = folder !== undefined && folder === initialFolder &&
    query.error instanceof APIError && query.error.status === 404;
  useEffect(() => {
    if (missing) setFolder(undefined);
  }, [missing]);

  function navigate(next?: string) {
    setFolder(next);
    setCreating(false);
    setCreateError('');
    heading.current?.focus();
  }

  async function createFolder(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const name = new FormData(event.currentTarget).get('name');
    if (typeof name !== 'string' || !name || createPending) return;
    setCreatePending(true);
    setCreateError('');
    try {
      const item = requireData(await apiClient.POST('/api/v1/drive/items/folders', { body: { name, parent_id: folder } }));
      await queryClient.invalidateQueries({ queryKey: ['drive', userID] });
      navigate(item.id);
    } catch (reason) {
      setCreateError(errorMessage(reason));
    } finally {
      setCreatePending(false);
    }
  }

  return (
    <>
      <h3 ref={heading} tabIndex={-1} className="drive-picker-path">
        {crumbs.length ? ['Drive', ...crumbs.map((crumb) => crumb.name)].join(' / ') : folder ? 'Destination folder' : 'Drive'}
      </h3>
      {(folder || allowCreate && !creating) && (
        <div className="drive-picker-tools">
          {folder && (
            <button type="button" className="secondary-button" disabled={busy}
              onClick={() => navigate(crumbs.at(-2)?.id)}><ArrowLeft size={16} aria-hidden="true" />Up one folder</button>
          )}
          {allowCreate && !creating && (
            <button type="button" className="secondary-button" disabled={busy || !query.isSuccess}
              onClick={() => setCreating(true)}><FolderPlus size={16} aria-hidden="true" />New folder</button>
          )}
        </div>
      )}
      {creating && (
        <form className="drive-picker-new" onSubmit={(event) => void createFolder(event)}>
          <div className="account-field">
            <label htmlFor={nameID}>New folder name</label>
            <input id={nameID} name="name" required autoComplete="off" autoFocus disabled={createPending} />
          </div>
          {createError && <p className="drive-error" role="alert">{createError}</p>}
          <div className="account-actions">
            <button type="submit" className="primary-button" disabled={createPending}>Create folder</button>
            <button type="button" className="secondary-button" aria-label="Cancel new folder" disabled={createPending}
              onClick={() => { setCreating(false); setCreateError(''); }}>Cancel</button>
          </div>
        </form>
      )}
      {query.isPending && <p>Loading folders…</p>}
      {query.isError && <button type="button" className="secondary-button" onClick={() => void query.refetch()}>Reload folders</button>}
      {query.isSuccess && folders.length === 0 && <p className="muted">No subfolders</p>}
      {folders.length > 0 && (
        <ul className="drive-picker-folders" aria-label="Subfolders">
          {folders.map((item) => (
            <li key={item.id}>
              <button type="button" className="drive-picker-folder" disabled={busy || canBrowse?.(item) === false}
                onClick={() => navigate(item.id)}>
                <Folder size={16} aria-hidden="true" /><bdi>{item.name}</bdi><ChevronRight size={14} aria-hidden="true" />
              </button>
            </li>
          ))}
        </ul>
      )}
      {query.hasNextPage && <button type="button" className="secondary-button" disabled={busy || query.isFetchingNextPage}
        onClick={() => void query.fetchNextPage()}>Load more folders</button>}
      {query.isSuccess && !allowed && <p className="muted">{invalidMessage}</p>}
      {error && <p className="drive-error" role="alert">{error}</p>}
      <div className="account-actions">
        <button ref={firstControl} type="button" className="secondary-button" disabled={busy} onClick={close}>Cancel</button>
        <button type="button" className="primary-button" disabled={busy || creating || !allowed} onClick={() => void submit(folder)}>{confirmLabel}</button>
      </div>
    </>
  );
}

function lastFolderKey(rememberAs: string, userID: string) {
  return `outpost.drive-folder.${rememberAs}.${userID}`;
}

function readLastFolder(rememberAs: string, userID: string) {
  try {
    return localStorage.getItem(lastFolderKey(rememberAs, userID)) || undefined;
  } catch {
    return undefined;
  }
}

function storeLastFolder(rememberAs: string, userID: string, folder?: string) {
  try {
    localStorage.setItem(lastFolderKey(rememberAs, userID), folder ?? '');
  } catch {
    // Browser storage is a convenience; the picker opens at the top of Drive without it.
  }
}

/**
 * A dialog that asks for one Drive folder and hands it to submit, which
 * does the work (save an attachment there, pick where a file comes from).
 * It stays open with the error shown when submit throws, and closes when
 * submit resolves. The Workspace root is passed as undefined. With
 * rememberAs, it opens at the folder last confirmed under that name, in
 * this browser.
 */
export function DriveFolderDialog({ userID, title, confirmLabel, testID = 'drive-folder-dialog', rememberAs, close, submit }: {
  userID: string;
  title: string;
  confirmLabel: string;
  testID?: string;
  rememberAs?: string;
  close: () => void;
  submit: (folder?: string) => Promise<void>;
}) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [initialFolder] = useState(() => rememberAs ? readLastFolder(rememberAs, userID) : undefined);
  const firstControl = useRef<HTMLButtonElement>(null);

  async function run(folder?: string) {
    if (pending) return;
    setPending(true);
    setError('');
    try {
      await submit(folder);
      if (rememberAs) storeLastFolder(rememberAs, userID, folder);
      close();
    } catch (reason) {
      setError(errorMessage(reason));
      setPending(false);
    }
  }

  return (
    <Dialog title={title} testID={testID} variant="account" initialFocus={firstControl}
      close={() => { if (!pending) close(); }}>
      <DriveFolderPicker userID={userID} pending={pending} error={error} confirmLabel={confirmLabel}
        invalidMessage="Choose a folder." initialFolder={initialFolder} allowCreate canSelect={() => true}
        firstControl={firstControl} close={close} submit={run} />
    </Dialog>
  );
}
