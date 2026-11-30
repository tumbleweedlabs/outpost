import { ArrowLeft, ChevronRight, Folder } from 'lucide-react';
import { useId, useRef, useState, type FormEvent } from 'react';
import { apiClient } from '../api/client';
import { APIError, checkResponse, requireData } from '../api/result';
import { Dialog } from '../components/ui/dialog';
import { formatLinkUpdates } from '../notes/link-updates';
import { useListing, type Breadcrumb, type Item } from './listing';
import { canTransferTo } from './transfer';
import './drive.css';

type NameAction = { kind: 'new-folder'; parent?: string } | { kind: 'rename'; item: Item };
type TransferAction = { kind: 'move' | 'copy'; items: Pick<Item, 'id' | 'parent_id'>[] };
export type OrganizeAction = NameAction | TransferAction;
export type DriveAction = OrganizeAction | { kind: 'trash'; items: Item[] };

export async function runDriveAction(action: DriveAction, value?: string) {
  switch (action.kind) {
    case 'trash': {
      const response = await apiClient.POST('/api/v1/drive/trash', {
        body: { item_ids: action.items.map((item) => item.id) },
      });
      checkResponse(response);
      if (response.response.status === 202) return 'Trash operation queued in Activity & Uploads.';
      return action.items.length === 1 ? 'Item moved to Trash.' : `${action.items.length} items moved to Trash.`;
    }
    case 'new-folder': {
      const item = requireData(await apiClient.POST('/api/v1/drive/items/folders', {
        body: { name: value!, parent_id: action.parent },
      }));
      return item.name.startsWith('.') ? 'Folder created and hidden in Drive.' : 'Folder created.';
    }
    case 'rename': {
      const item = requireData(await apiClient.PATCH('/api/v1/drive/items/{id}', {
        params: { path: { id: action.item.id } }, body: { name: value! },
      }));
      if ('job_id' in item) return 'Rename queued in Activity & Uploads.';
      const message = item.name.startsWith('.') ? 'Item renamed and hidden in Drive.' : 'Item renamed.';
      return [message, formatLinkUpdates(item.link_updates)].filter(Boolean).join(' ');
    }
    case 'move':
    case 'copy': {
      const result = requireData(await apiClient.POST('/api/v1/drive/items/transfer', {
        body: { item_ids: action.items.map((item) => item.id), operation: action.kind, destination_id: value },
      }));
      if ('job_id' in result) return 'Transfer queued in Activity & Uploads.';
      if (action.kind === 'move') return ['Items moved.', formatLinkUpdates(result.link_updates)].filter(Boolean).join(' ');
      const skipped = result.skipped_entries ?? 0;
      if (skipped === 1) return 'Items copied. One ignored entry was skipped.';
      return skipped > 1 ? `Items copied. ${skipped} ignored entries were skipped.` : 'Items copied.';
    }
  }
}

export function DriveOrganizeDialog({ userID, action, close, submit, refresh }: {
  userID: string;
  action: OrganizeAction;
  close: () => void;
  submit: (action: OrganizeAction, value?: string) => Promise<void>;
  refresh: () => Promise<void>;
}) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [hiddenName, setHiddenName] = useState(false);
  const firstField = useRef<HTMLInputElement>(null);
  const firstPickerControl = useRef<HTMLButtonElement>(null);
  const nameID = useId();

  async function run(value?: string) {
    if (pending) return;
    setPending(true);
    setError('');
    try {
      await submit(action, value);
      close();
    } catch (reason) {
      if (reason instanceof APIError && reason.code === 'drive_partial_mutation') {
        await refresh();
      }
      setError(reason instanceof APIError ? reason.message : reason instanceof Error ? reason.message : 'The storage operation failed. Try again.');
      setPending(false);
    }
  }

  if (action.kind === 'move' || action.kind === 'copy') {
    const verb = action.kind === 'move' ? 'Move' : 'Copy';
    return (
      <Dialog title={verb + ' to folder'} testID="drive-destination" variant="account"
        initialFocus={firstPickerControl} close={() => { if (!pending) close(); }}>
        <DriveFolderPicker userID={userID} pending={pending} error={error} confirmLabel={verb + ' here'}
          invalidMessage="Choose a different destination folder."
          canBrowse={(item) => !action.items.some(({ id }) => id === item.id)}
          canSelect={(folder, crumbs) => canTransferTo(action.items, folder, crumbs.map(({ id }) => id))}
          firstControl={firstPickerControl} close={close} submit={run} />
      </Dialog>
    );
  }

  const title = action.kind === 'rename' ? 'Rename item' : 'New folder';
  const originalName = action.kind === 'rename' ? action.item.name : '';
  const lastDot = action.kind === 'rename' && action.item.kind === 'file' ? originalName.lastIndexOf('.') : -1;
  const hasExtension = lastDot > 0 && lastDot < originalName.length - 1;
  const basename = hasExtension ? originalName.slice(0, lastDot) : originalName;
  const extension = hasExtension ? originalName.slice(lastDot) : '';
  const extensionID = nameID + '-extension';
  const hiddenID = nameID + '-hidden';
  const description = [extension && extensionID, hiddenName && hiddenID].filter(Boolean).join(' ') || undefined;

  function submitName(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const name = firstField.current?.value;
    if (name) void run(name + extension);
  }
  return (
    <Dialog title={title} testID="drive-name" variant="account"
      initialFocus={firstField} close={() => { if (!pending) close(); }}>
      <form className="account-form" onSubmit={submitName}>
        <div className={extension ? 'account-field grid-cols-[minmax(0,1fr)_fit-content(40%)] items-center gap-x-2' : 'account-field'}>
          <label className="col-span-full" htmlFor={nameID}>Name</label>
          <input ref={firstField} id={nameID} required autoComplete="off"
            aria-describedby={description}
            onChange={(event) => setHiddenName(event.target.value.startsWith('.'))}
            defaultValue={basename} disabled={pending} />
          {extension && <span id={extensionID} className="muted min-w-0 wrap-anywhere" dir="auto">{extension}</span>}
        </div>
        {hiddenName && <p id={hiddenID} className="muted" role="status">This name starts with a dot and will be hidden in Drive.</p>}
        {error && <p className="drive-error" role="alert">{error}</p>}
        <div className="account-actions">
          <button type="submit" className="primary-button" disabled={pending}>{action.kind === 'rename' ? 'Rename' : 'Create folder'}</button>
          <button type="button" className="secondary-button" disabled={pending} onClick={close}>Cancel</button>
        </div>
      </form>
    </Dialog>
  );
}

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
