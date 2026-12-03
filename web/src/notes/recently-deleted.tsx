/*
 * Recently deleted: the notes deleted from the Notes folder, still in Drive's
 * Trash. Restore puts one back in its folder; Delete permanently asks first.
 */
import { useInfiniteQuery, useMutation, useQueryClient, type InfiniteData, type QueryKey } from '@tanstack/react-query';
import { Folder, RotateCcw, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { apiClient } from '../api/client';
import { APIError, checkResponse, requireData } from '../api/result';
import type { components } from '../api/schema';
import { ConfirmDialog } from '../components/ui/confirm-dialog';
import { IconButton } from '../components/ui/icon-button';
import { RelativeTime } from '../components/ui/relative-time';
import { showToast } from '../components/ui/toast';
import { isIndexing } from '../drive/listing';
import { isMarkdownFile } from './api';

type TrashListing = components['schemas']['TrashListing'];
type TrashItem = components['schemas']['TrashItem'];

const day = 24 * 60 * 60 * 1000;

export function deletedNotesKey(userID: string) {
  return ['notes', userID, 'deleted'] as const;
}

/** Notes and note folders, without attachments that were deleted alongside them. */
function isNoteEntry(item: TrashItem) {
  return item.kind === 'folder' || isMarkdownFile(item.original_path);
}

function displayName(item: TrashItem) {
  const name = item.original_path.slice(item.original_path.lastIndexOf('/') + 1);
  return item.kind === 'file' ? name.replace(/\.md$/i, '') : name;
}

/** The folder it was in, as Notes shows it: "Notes" for the top, else the folder's own name. */
function fromFolder(path: string) {
  const parent = path.slice(0, path.lastIndexOf('/'));
  return parent.slice(parent.lastIndexOf('/') + 1);
}

export function useDeletedNotes(userID: string, notesPath: string | undefined) {
  return useInfiniteQuery<TrashListing, Error, InfiniteData<TrashListing>, QueryKey, string | undefined>({
    queryKey: [...deletedNotesKey(userID), notesPath],
    enabled: Boolean(notesPath),
    initialPageParam: undefined,
    retry: (failureCount, error) => !isIndexing(error) && failureCount < 1,
    getNextPageParam: (page) => page.next_cursor ?? undefined,
    queryFn: async ({ signal, pageParam }) => requireData(await apiClient.GET('/api/v1/drive/trash', {
      signal, params: { query: { under: notesPath, cursor: pageParam, limit: 200 } },
    })),
  });
}

export function RecentlyDeletedList({ userID, notesPath, canDelete, onRestored }: {
  userID: string;
  notesPath: string | undefined;
  canDelete: boolean;
  /** Opens a restored note. */
  onRestored: (id: string) => void;
}) {
  const queryClient = useQueryClient();
  const query = useDeletedNotes(userID, notesPath);
  const retention = query.data?.pages[0]?.retention_days ?? 30;
  // Soonest to expire comes first from the API; the most recently deleted reads better on top.
  const items = (query.data?.pages.flatMap((page) => page.items ?? []) ?? []).filter(isNoteEntry).reverse();
  const [purging, setPurging] = useState<TrashItem>();

  const refresh = () => Promise.all([
    queryClient.invalidateQueries({ queryKey: ['notes', userID] }),
    queryClient.invalidateQueries({ queryKey: ['drive', userID] }),
  ]);

  const restore = useMutation({
    mutationFn: async (item: TrashItem) => requireData(await apiClient.POST('/api/v1/drive/trash/{id}/restore', {
      params: { path: { id: item.id } },
    })),
    onSuccess: (result, item) => {
      void refresh();
      if ('job_id' in result) {
        showToast({ message: 'Restore queued in Activity & Uploads.' });
        return;
      }
      const name = displayName(item);
      const folder = fromFolder(result.path);
      showToast({
        message: `Restored “${name}” to ${folder}`,
        action: item.kind === 'file' ? { label: 'Open', run: () => onRestored(result.item.id) } : undefined,
      });
    },
    onError: (error, item) => showToast({
      message: `Could not restore “${displayName(item)}”.`,
      detail: error instanceof APIError ? error.message : undefined, tone: 'error',
    }),
  });

  const purge = useMutation({
    mutationFn: async (item: TrashItem) => {
      checkResponse(await apiClient.DELETE('/api/v1/drive/trash/{id}', { params: { path: { id: item.id } } }));
    },
    onSuccess: (_, item) => {
      setPurging(undefined);
      void refresh();
      showToast({ message: `Deleted “${displayName(item)}” permanently` });
    },
  });

  if (query.isPending) return <p className="notes-list-status">Loading recently deleted notes…</p>;
  if (isIndexing(query.error)) return <p className="notes-list-status">Indexing notes…</p>;
  if (query.isError && !query.data) return (
    <button type="button" className="secondary-button" onClick={() => void query.refetch()}>Reload recently deleted notes</button>
  );

  return (
    <>
      <p className="notes-deleted-hint">Deleted notes stay here for {retention} days, then are removed for good.</p>
      {items.length === 0 ? <p className="notes-list-status">No recently deleted notes</p> : (
        <ul className="notes-list notes-deleted-list" data-testid="notes-deleted-list">
          {items.map((item) => {
            const name = displayName(item);
            const deleted = new Date(new Date(item.expires_at).valueOf() - retention * day);
            return (
              <li key={item.id} className="notes-list-row notes-deleted-row" data-trash-id={item.id}>
                <div className="notes-deleted-copy">
                  <span className="notes-list-title" id={`deleted-${item.id}`}>
                    {item.kind === 'folder' && <Folder size={14} aria-hidden="true" />}
                    <bdi>{name}</bdi>
                  </span>
                  <span className="notes-list-meta">
                    Deleted <RelativeTime value={deleted} format="day" className="notes-list-time" />
                    <span className="notes-deleted-from">from <bdi>{fromFolder(item.original_path)}</bdi></span>
                  </span>
                </div>
                {canDelete && <div className="notes-deleted-actions">
                  <IconButton icon={RotateCcw} label="Restore" aria-label={`Restore ${name}`}
                    disabled={restore.isPending} onClick={() => restore.mutate(item)} />
                  <IconButton icon={Trash2} label="Delete permanently" aria-label={`Delete ${name} permanently`} tone="danger"
                    disabled={purge.isPending} onClick={() => { purge.reset(); setPurging(item); }} />
                </div>}
              </li>
            );
          })}
        </ul>
      )}
      {query.hasNextPage && <button type="button" className="secondary-button notes-list-more" disabled={query.isFetchingNextPage}
        onClick={() => void query.fetchNextPage()}>{query.isFetchingNextPage ? 'Loading…' : 'Load more'}</button>}
      {purging && <ConfirmDialog title={`Delete “${displayName(purging)}” permanently?`} confirmLabel="Delete permanently" destructive
        message={purging.kind === 'folder' ? 'The folder and every note in it are removed for good. This can’t be undone.'
          : 'The note is removed for good. This can’t be undone.'}
        onConfirm={() => purge.mutate(purging)} pending={purge.isPending}
        error={purge.error ? purge.error instanceof APIError ? purge.error.message : 'Could not delete it.' : undefined}
        close={() => setPurging(undefined)} />}
    </>
  );
}
