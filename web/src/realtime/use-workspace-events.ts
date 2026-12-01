import { useEffect, useState } from 'react';
import { useQueryClient, type QueryClient } from '@tanstack/react-query';
import { endSession } from '../api/queries';
import { applyMailCounts, mailFoldersKey, type MailFolder } from '../mail/api';
import { connectEvents, startEventStream, type ConnectionStatus } from './events';
import { notifyNoteRefresh } from './note-refresh';

export function useWorkspaceEvents(userID: string) {
  const queryClient = useQueryClient();
  const [status, setStatus] = useState<ConnectionStatus>('connecting');

  useEffect(() => {
    // A refetch started before a change can answer with data from before it, and TanStack
    // reuses such an in-flight request instead of starting another one. These refreshers
    // cancel it, refetch once the burst of events settles, and run again if more arrived.
    const birthdays = coalescedRefresher(queryClient, ['calendar-birthdays', userID]);
    const mail = coalescedRefresher(queryClient, ['mail', userID]);
    const queueBirthdayRefresh = birthdays.queue;
    function refresh() {
      queueBirthdayRefresh();
      mail.queue();
      void queryClient.invalidateQueries({
        refetchType: 'active',
        predicate: ({ queryKey }) => queryKey[0] !== 'calendar-birthdays' && queryKey[0] !== 'mail',
      });
    }
    let searchRefresh: ReturnType<typeof setTimeout> | undefined;
    let usageRefresh: ReturnType<typeof setTimeout> | undefined;
    function invalidateStorageUsage() {
      // Reconciliation and folder operations can emit batches of item changes.
      usageRefresh ??= setTimeout(() => {
        usageRefresh = undefined;
        void queryClient.invalidateQueries({ queryKey: ['storage-usage', userID] });
      }, 200);
    }
    setStatus('connecting');
    const stop = startEventStream(connectEvents, {
      status: setStatus,
      opened(reconnected) {
        if (reconnected) refresh();
        else {
          // A query that already started may have missed a change before the stream opened.
          birthdays.queueIfStarted();
          mail.queueIfStarted();
        }
        notifyNoteRefresh({ userID, reconnect: reconnected });
      },
      ended() {
        void endSession(queryClient, userID);
      },
      event({ event, data }) {
        if (event === 'resync.required') {
          refresh();
          notifyNoteRefresh({ userID, reconnect: true });
        }
        if (event === 'job.updated') {
          void queryClient.invalidateQueries({ queryKey: ['jobs'] });
          let job: { kind?: unknown; status?: unknown } | null;
          try {
            job = JSON.parse(data);
          } catch {
            return;
          }
          if (job?.kind === 'sync.calendar_feed') {
            void queryClient.invalidateQueries({ queryKey: ['calendar', userID, 'sync-connections'] });
          }
          if (job?.status === 'succeeded' && (job.kind === 'drive.search.extract' || job.kind === 'drive.search.rebuild')) {
            clearTimeout(searchRefresh);
            searchRefresh = setTimeout(() => {
              void queryClient.invalidateQueries({ queryKey: ['drive', userID, 'search'] });
            }, 100);
          }
        }
        if (event === 'preview.ready') {
          try {
            const preview = JSON.parse(data);
            if (typeof preview?.item_id !== 'string') return;
            const variant = preview.variant === 'thumb' ? (preview.display_preview ? 'preview' : 'thumbnail') : undefined;
            if (variant) {
              void queryClient.invalidateQueries({
                queryKey: ['drive', variant, userID, preview.item_id],
                predicate: ({ state }) => !!state.data && typeof state.data === 'object' && 'retryAfter' in state.data,
              });
            }
            if (variant === 'thumbnail') {
              void queryClient.invalidateQueries({
                queryKey: ['drive', 'preview-metadata', userID, preview.item_id],
                predicate: ({ state }) => !!state.data && typeof state.data === 'object' &&
                  'video_metadata_pending' in state.data && state.data.video_metadata_pending === true,
              });
            }
          } catch {
            // Retry-After polling also covers a missing or malformed notification.
          }
        }
        if (event === 'mail.counts_updated') {
          try {
            const update = JSON.parse(data);
            queryClient.setQueryData<MailFolder[]>(mailFoldersKey(userID), (folders) => applyMailCounts(folders, update));
          } catch {
            // The next folder refetch carries the counts.
          }
        }
        if (event === 'item.changed' || event === 'sync.status') {
          let payload: { pillar?: unknown; resource_type?: unknown; resource_id?: unknown } | null = null;
          try {
            payload = JSON.parse(data);
          } catch {
            return;
          }
          const pillar = payload?.pillar;
          if (pillar === 'mail') {
            mail.queue();
          } else if (typeof pillar === 'string') {
            void queryClient.invalidateQueries({ queryKey: [pillar] });
            if (pillar === 'contacts') queueBirthdayRefresh();
            if (pillar === 'drive') void queryClient.invalidateQueries({ queryKey: ['notes'] });
            if (pillar === 'notes') void queryClient.invalidateQueries({ queryKey: ['drive'] });
          }
          if (event === 'item.changed' && pillar === 'drive') {
            invalidateStorageUsage();
            void queryClient.invalidateQueries({
              queryKey: ['note-attachments', userID],
              // A note's own autosave does not change the files it links to.
              predicate: ({ queryKey }) => queryKey[2] !== payload?.resource_id,
            });
            if (payload?.resource_type === 'storage') {
              void queryClient.invalidateQueries({ queryKey: ['capabilities'] });
              notifyNoteRefresh({ userID, reconnect: true });
            } else if (payload?.resource_type === 'item' && typeof payload.resource_id === 'string') {
              notifyNoteRefresh({ userID, itemID: payload.resource_id });
            }
          } else if (event === 'item.changed' && pillar === 'notes' && payload?.resource_type === 'note_folder') {
            notifyNoteRefresh({ userID });
          }
        }
      },
    });
    return () => {
      clearTimeout(searchRefresh);
      clearTimeout(usageRefresh);
      birthdays.stop();
      mail.stop();
      stop();
    };
  }, [queryClient, userID]);
  return status;
}

function coalescedRefresher(queryClient: QueryClient, queryKey: readonly unknown[]) {
  const filters = { queryKey };
  let timer: ReturnType<typeof setTimeout> | undefined;
  let needed = false;
  let refreshing = false;
  let stopped = false;
  async function run() {
    if (refreshing || !needed || stopped) return;
    needed = false;
    refreshing = true;
    try {
      await queryClient.cancelQueries({ ...filters, type: 'active' });
      await queryClient.invalidateQueries(filters, { cancelRefetch: false });
    } finally {
      refreshing = false;
      if (timer === undefined && needed) void run();
    }
  }
  function queue() {
    needed = true;
    clearTimeout(timer);
    timer = setTimeout(() => {
      timer = undefined;
      void run();
    }, 120);
  }
  return {
    queue,
    queueIfStarted() {
      const started = queryClient.getQueryCache().findAll({ ...filters, type: 'active' }).some(({ state }) =>
        state.fetchStatus === 'fetching' || state.dataUpdatedAt > 0);
      if (started) queue();
    },
    stop() {
      stopped = true;
      needed = false;
      clearTimeout(timer);
    },
  };
}
