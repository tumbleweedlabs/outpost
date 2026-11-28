import { useEffect, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { endSession } from '../api/queries';
import { connectEvents, startEventStream, type ConnectionStatus } from './events';

export function useWorkspaceEvents(userID: string) {
  const queryClient = useQueryClient();
  const [status, setStatus] = useState<ConnectionStatus>('connecting');

  useEffect(() => {
    const refresh = () => void queryClient.invalidateQueries({ refetchType: 'active' });
    let searchRefresh: ReturnType<typeof setTimeout> | undefined;
    setStatus('connecting');
    const stop = startEventStream(connectEvents, {
      status: setStatus,
      opened(reconnected) {
        if (reconnected) refresh();
      },
      ended() {
        void endSession(queryClient, userID);
      },
      event({ event, data }) {
        if (event === 'resync.required') refresh();
        if (event === 'job.updated') {
          void queryClient.invalidateQueries({ queryKey: ['jobs'] });
          let job: { kind?: unknown; status?: unknown } | null;
          try {
            job = JSON.parse(data);
          } catch {
            return;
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
        if (event === 'item.changed' || event === 'sync.status') {
          let payload: { pillar?: unknown; resource_type?: unknown } | null = null;
          try {
            payload = JSON.parse(data);
          } catch {
            return;
          }
          const pillar = payload?.pillar;
          if (typeof pillar === 'string') {
            void queryClient.invalidateQueries({ queryKey: [pillar] });
            if (pillar === 'drive') void queryClient.invalidateQueries({ queryKey: ['notes'] });
            if (pillar === 'notes') void queryClient.invalidateQueries({ queryKey: ['drive'] });
          }
          if (event === 'item.changed' && pillar === 'drive' && payload?.resource_type === 'storage') {
            void queryClient.invalidateQueries({ queryKey: ['capabilities'] });
          }
        }
      },
    });
    return () => {
      clearTimeout(searchRefresh);
      stop();
    };
  }, [queryClient, userID]);
  return status;
}
