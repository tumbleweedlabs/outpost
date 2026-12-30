import { ArrowLeft, ChevronRight, File as FileIcon, Folder } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { APIError } from '../api/result';
import { isPersistentBrowserStorageAllowed } from '../session/host';
import { ListEnd } from '../components/ui/list-end';
import { isIndexing, useListing, type Item } from './listing';
import { formatSize } from './views';
import './drive.css';

function lastFolderKey(rememberAs: string, userID: string) {
  return `outpost.drive-item-folder.${rememberAs}.${userID}`;
}

export function readLastFolder(rememberAs: string, userID: string) {
  if (!isPersistentBrowserStorageAllowed(userID)) return undefined;
  try {
    return localStorage.getItem(lastFolderKey(rememberAs, userID)) || undefined;
  } catch {
    return undefined;
  }
}

export function storeLastFolder(rememberAs: string, userID: string, folder?: string) {
  if (!isPersistentBrowserStorageAllowed(userID)) return;
  try {
    localStorage.setItem(lastFolderKey(rememberAs, userID), folder ?? '');
  } catch {
    // Browser storage is a convenience; the picker opens at the top of Drive without it.
  }
}

/**
 * Shared Drive picker for choosing a file (or a file or folder).
 * Reuses Drive's listing, breadcrumbs and folder navigation so any pillar
 * (Mail composer, etc.) can pick Drive items consistently.
 */
export function DriveItemPicker({
  userID,
  selection = 'file',
  pending = false,
  error = '',
  confirmLabel,
  rememberAs,
  itemHint,
  close,
  submit,
}: {
  userID: string;
  selection?: 'file' | 'any';
  pending?: boolean;
  error?: string;
  confirmLabel: string;
  rememberAs?: string;
  itemHint?: (item: Item) => string | undefined;
  close: () => void;
  submit: (item: Item) => Promise<void> | void;
}) {
  const [initialFolder] = useState(() =>
    rememberAs ? readLastFolder(rememberAs, userID) : undefined,
  );
  const [folder, setFolder] = useState<string | undefined>(initialFolder);
  const [selected, setSelected] = useState<Item | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);

  const query = useListing(userID, folder, false);
  const crumbs = query.data?.pages[0]?.breadcrumbs ?? [];
  const items = query.data?.pages.flatMap((page) => page.items ?? []) ?? [];

  // A remembered folder that was deleted or moved to Trash falls back to the top of Drive.
  const missing =
    folder !== undefined &&
    folder === initialFolder &&
    query.error instanceof APIError &&
    query.error.status === 404;
  useEffect(() => {
    if (missing) setFolder(undefined);
  }, [missing]);

  function navigate(next?: string) {
    setFolder(next);
    setSelected(null);
    heading.current?.focus();
  }

  function confirm(item: Item) {
    if (pending) return;
    if (rememberAs) storeLastFolder(rememberAs, userID, folder);
    void submit(item);
  }

  return (
    <>
      <h3 ref={heading} tabIndex={-1} className="drive-picker-path">
        {crumbs.length
          ? ['Drive', ...crumbs.map((crumb) => crumb.name)].join(' / ')
          : folder
            ? 'Folder'
            : 'Drive'}
      </h3>
      {folder && (
        <div className="drive-picker-tools">
          <button
            type="button"
            className="secondary-button"
            disabled={pending}
            onClick={() => navigate(crumbs.at(-2)?.id)}
          >
            <ArrowLeft size={16} aria-hidden="true" />
            Up one folder
          </button>
        </div>
      )}
      {query.isPending && (
        <p className="muted" role="status">
          Loading Drive…
        </p>
      )}
      {query.isError &&
        !query.data &&
        (isIndexing(query.error) ? (
          <p className="muted" role="status">
            Drive is indexing your files…
          </p>
        ) : (
          <button type="button" className="secondary-button" onClick={() => void query.refetch()}>
            Reload Drive
          </button>
        ))}
      {query.isSuccess && items.length === 0 && !query.hasNextPage && (
        <p className="muted">{folder ? 'This folder is empty.' : 'No files in Drive yet.'}</p>
      )}
      {items.length > 0 && (
        <ul
          className="drive-picker-folders"
          aria-label="Drive items"
          data-testid="drive-item-picker-list"
        >
          {items.map((item) => {
            const isFolder = item.kind === 'folder';
            const canSelectFolder = selection === 'any';
            const isSelected = selected?.id === item.id;
            const hint = !isFolder ? itemHint?.(item) : undefined;

            if (isFolder && !canSelectFolder) {
              return (
                <li key={item.id} className="drive-picker-row">
                  <button
                    type="button"
                    className="drive-picker-folder"
                    disabled={pending}
                    onClick={() => navigate(item.id)}
                  >
                    <Folder size={16} aria-hidden="true" />
                    <bdi>{item.name}</bdi>
                    <ChevronRight size={14} aria-hidden="true" />
                  </button>
                </li>
              );
            }

            if (isFolder && canSelectFolder) {
              return (
                <li key={item.id} className="drive-picker-row">
                  <button
                    type="button"
                    className="drive-picker-item"
                    aria-pressed={isSelected}
                    disabled={pending}
                    onClick={() => setSelected(item)}
                    onDoubleClick={() => navigate(item.id)}
                  >
                    <Folder size={16} aria-hidden="true" />
                    <bdi>{item.name}</bdi>
                    <span className="drive-picker-meta">Folder</span>
                  </button>
                  <button
                    type="button"
                    className="icon-button drive-picker-open"
                    aria-label={`Open ${item.name}`}
                    title={`Open ${item.name}`}
                    disabled={pending}
                    onClick={() => navigate(item.id)}
                  >
                    <ChevronRight size={15} aria-hidden="true" />
                  </button>
                </li>
              );
            }

            return (
              <li key={item.id} className="drive-picker-row">
                <button
                  type="button"
                  className="drive-picker-item"
                  aria-pressed={isSelected}
                  disabled={pending}
                  onClick={() => setSelected(item)}
                  onDoubleClick={() => confirm(item)}
                >
                  <FileIcon size={16} aria-hidden="true" />
                  <bdi>{item.name}</bdi>
                  {hint && <span className="drive-picker-badge">{hint}</span>}
                  <span className="drive-picker-meta">{formatSize(item.size_bytes)}</span>
                </button>
              </li>
            );
          })}
        </ul>
      )}
      {query.data && (
        <ListEnd
          list={{
            hasNextPage: query.hasNextPage,
            isFetching: pending || query.isFetching,
            isFetchingNextPage: query.isFetchingNextPage,
            isFetchNextPageError: query.isFetchNextPageError,
            fetchNextPage: query.fetchNextPage,
          }}
          loading="Loading more items…"
          error="Could not load more items."
          compact
          scrollMargin="160px"
          testID="drive-item-picker-list-end"
        />
      )}
      {error && (
        <p className="drive-error" role="alert">
          {error}
        </p>
      )}
      <div className="account-actions">
        <button type="button" className="secondary-button" disabled={pending} onClick={close}>
          Cancel
        </button>
        <button
          type="button"
          className="primary-button"
          disabled={pending || !selected}
          onClick={() => selected && confirm(selected)}
        >
          {pending ? 'Working…' : confirmLabel}
        </button>
      </div>
    </>
  );
}
