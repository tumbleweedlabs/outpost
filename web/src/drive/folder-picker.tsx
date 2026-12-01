import { ArrowLeft, ChevronRight, Folder } from 'lucide-react';
import { useRef, useState } from 'react';
import { APIError } from '../api/result';
import { Dialog } from '../components/ui/dialog';
import { useListing, type Breadcrumb, type Item } from './listing';
import './drive.css';

/**
 * Browses the Workspace's Drive folders and confirms one. It knows nothing
 * about what is being placed there: the caller decides which folders can be
 * chosen and what confirming does.
 */
export function DriveFolderPicker({ userID, pending, error, confirmLabel, invalidMessage,
  canBrowse, canSelect, firstControl, close, submit }: {
  userID: string; pending: boolean; error: string; confirmLabel: string; invalidMessage: string;
  canBrowse?: (folder: Item) => boolean;
  canSelect: (folder: string | undefined, crumbs: Breadcrumb[]) => boolean;
  firstControl: React.RefObject<HTMLButtonElement | null>;
  close: () => void; submit: (folder?: string) => Promise<void>;
}) {
  const [folder, setFolder] = useState<string>();
  const query = useListing(userID, folder, true);
  const crumbs = query.data?.pages[0]?.breadcrumbs ?? [];
  const folders = query.data?.pages.flatMap((page) => page.items ?? []) ?? [];
  const allowed = query.isSuccess && canSelect(folder, crumbs);
  const heading = useRef<HTMLHeadingElement>(null);

  function navigate(next?: string) {
    setFolder(next);
    heading.current?.focus();
  }

  return (
    <>
      <h3 ref={heading} tabIndex={-1} className="drive-picker-path">
        {crumbs.length ? ['Drive', ...crumbs.map((crumb) => crumb.name)].join(' / ') : folder ? 'Destination folder' : 'Drive'}
      </h3>
      {folder && (
        <button type="button" className="secondary-button drive-picker-up" disabled={pending}
          onClick={() => navigate(crumbs.at(-2)?.id)}><ArrowLeft size={16} aria-hidden="true" />Up one folder</button>
      )}
      {query.isPending && <p>Loading folders…</p>}
      {query.isError && <button type="button" className="secondary-button" onClick={() => void query.refetch()}>Reload folders</button>}
      {query.isSuccess && folders.length === 0 && <p className="muted">No subfolders</p>}
      {folders.length > 0 && (
        <ul className="drive-picker-folders" aria-label="Subfolders">
          {folders.map((item) => (
            <li key={item.id}>
              <button type="button" className="drive-picker-folder" disabled={pending || canBrowse?.(item) === false}
                onClick={() => navigate(item.id)}>
                <Folder size={16} aria-hidden="true" /><bdi>{item.name}</bdi><ChevronRight size={14} aria-hidden="true" />
              </button>
            </li>
          ))}
        </ul>
      )}
      {query.hasNextPage && <button type="button" className="secondary-button" disabled={pending || query.isFetchingNextPage}
        onClick={() => void query.fetchNextPage()}>Load more folders</button>}
      {query.isSuccess && !allowed && <p className="muted">{invalidMessage}</p>}
      {error && <p className="drive-error" role="alert">{error}</p>}
      <div className="account-actions">
        <button ref={firstControl} type="button" className="secondary-button" disabled={pending} onClick={close}>Cancel</button>
        <button type="button" className="primary-button" disabled={pending || !allowed} onClick={() => void submit(folder)}>{confirmLabel}</button>
      </div>
    </>
  );
}

/**
 * A dialog that asks for one Drive folder and hands it to submit, which
 * does the work (save an attachment there, pick where a file comes from).
 * It stays open with the error shown when submit throws, and closes when
 * submit resolves. The Workspace root is passed as undefined.
 */
export function DriveFolderDialog({ userID, title, confirmLabel, testID = 'drive-folder-dialog', close, submit }: {
  userID: string;
  title: string;
  confirmLabel: string;
  testID?: string;
  close: () => void;
  submit: (folder?: string) => Promise<void>;
}) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const firstControl = useRef<HTMLButtonElement>(null);

  async function run(folder?: string) {
    if (pending) return;
    setPending(true);
    setError('');
    try {
      await submit(folder);
      close();
    } catch (reason) {
      setError(reason instanceof APIError ? reason.message : reason instanceof Error ? reason.message : 'That did not work. Try again.');
      setPending(false);
    }
  }

  return (
    <Dialog title={title} testID={testID} variant="account" initialFocus={firstControl}
      close={() => { if (!pending) close(); }}>
      <DriveFolderPicker userID={userID} pending={pending} error={error} confirmLabel={confirmLabel}
        invalidMessage="Choose a folder." canSelect={() => true}
        firstControl={firstControl} close={close} submit={run} />
    </Dialog>
  );
}
