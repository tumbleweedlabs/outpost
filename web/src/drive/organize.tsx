import { ArrowLeft, ChevronRight, Folder } from 'lucide-react';
import { useId, useRef, useState, type FormEvent } from 'react';
import { apiClient } from '../api/client';
import { APIError, checkResponse, requireData } from '../api/result';
import { Dialog } from '../components/ui/dialog';
import { useListing, type Item } from './listing';
import { canTransferTo } from './transfer';

type NameAction = { kind: 'new-folder'; parent?: string } | { kind: 'rename'; item: Item };
type TransferAction = { kind: 'move' | 'copy'; items: Item[] };
type OrganizeAction = NameAction | TransferAction;
export type DriveAction = OrganizeAction | { kind: 'trash'; items: Item[] };

export async function runDriveAction(action: DriveAction, value?: string) {
  switch (action.kind) {
    case 'trash': {
      checkResponse(await apiClient.POST('/api/v1/drive/trash', {
        body: { item_ids: action.items.map((item) => item.id) },
      }));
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
      return item.name.startsWith('.') ? 'Item renamed and hidden in Drive.' : 'Item renamed.';
    }
    case 'move':
    case 'copy': {
      const result = requireData(await apiClient.POST('/api/v1/drive/items/transfer', {
        body: { item_ids: action.items.map((item) => item.id), operation: action.kind, destination_id: value },
      }));
      if (action.kind === 'move') return 'Items moved.';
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
      setError(reason instanceof APIError ? reason.message : 'The storage operation failed. Try again.');
      setPending(false);
    }
  }

  if (action.kind === 'move' || action.kind === 'copy') {
    const verb = action.kind === 'move' ? 'Move' : 'Copy';
    return (
      <Dialog title={verb + ' to folder'} testID="drive-destination" variant="account"
        initialFocus={firstPickerControl} close={() => { if (!pending) close(); }}>
        <DestinationPicker userID={userID} action={action} verb={verb} pending={pending} error={error}
          firstControl={firstPickerControl} close={close} submit={run} />
      </Dialog>
    );
  }

  const title = action.kind === 'rename' ? 'Rename item' : 'New folder';
  function submitName(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const name = firstField.current?.value;
    if (name) void run(name);
  }
  return (
    <Dialog title={title} testID="drive-name" variant="account"
      initialFocus={firstField} close={() => { if (!pending) close(); }}>
      <form className="account-form" onSubmit={submitName}>
        <label className="account-field" htmlFor={nameID}>Name
          <input ref={firstField} id={nameID} required autoComplete="off"
            aria-describedby={hiddenName ? nameID + '-hidden' : undefined}
            onChange={(event) => setHiddenName(event.target.value.startsWith('.'))}
            defaultValue={action.kind === 'rename' ? action.item.name : undefined} disabled={pending} />
        </label>
        {hiddenName && <p id={nameID + '-hidden'} className="muted" role="status">This name starts with a dot and will be hidden in Drive.</p>}
        {error && <p className="drive-error" role="alert">{error}</p>}
        <div className="account-actions">
          <button type="submit" className="primary-button" disabled={pending}>{action.kind === 'rename' ? 'Rename' : 'Create folder'}</button>
          <button type="button" className="secondary-button" disabled={pending} onClick={close}>Cancel</button>
        </div>
      </form>
    </Dialog>
  );
}

function DestinationPicker({ userID, action, verb, pending, error, firstControl, close, submit }: {
  userID: string; action: TransferAction; verb: string; pending: boolean; error: string;
  firstControl: React.RefObject<HTMLButtonElement | null>;
  close: () => void; submit: (folder?: string) => Promise<void>;
}) {
  const [folder, setFolder] = useState<string>();
  const query = useListing(userID, folder, true);
  const crumbs = query.data?.pages[0]?.breadcrumbs ?? [];
  const folders = query.data?.pages.flatMap((page) => page.items ?? []) ?? [];
  const allowed = query.isSuccess && canTransferTo(action.items, folder, crumbs.map((crumb) => crumb.id));
  const selected = new Set(action.items.map((item) => item.id));
  const heading = useRef<HTMLHeadingElement>(null);

  function navigate(next?: string) {
    setFolder(next);
    heading.current?.focus();
  }

  return (
    <>
      <h3 ref={heading} tabIndex={-1} className="drive-picker-path">
        {crumbs.length ? ['All Files', ...crumbs.map((crumb) => crumb.name)].join(' / ') : folder ? 'Destination folder' : 'All Files'}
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
              <button type="button" className="drive-picker-folder" disabled={pending || selected.has(item.id)}
                onClick={() => navigate(item.id)}>
                <Folder size={16} aria-hidden="true" /><bdi>{item.name}</bdi><ChevronRight size={14} aria-hidden="true" />
              </button>
            </li>
          ))}
        </ul>
      )}
      {query.hasNextPage && <button type="button" className="secondary-button" disabled={pending || query.isFetchingNextPage}
        onClick={() => void query.fetchNextPage()}>Load more folders</button>}
      {query.isSuccess && !allowed && <p className="muted">Choose a different destination folder.</p>}
      {error && <p className="drive-error" role="alert">{error}</p>}
      <div className="account-actions">
        <button ref={firstControl} type="button" className="secondary-button" disabled={pending} onClick={close}>Cancel</button>
        <button type="button" className="primary-button" disabled={pending || !allowed} onClick={() => void submit(folder)}>{verb} here</button>
      </div>
    </>
  );
}
