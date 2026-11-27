import { useEffect, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { endSession } from '../api/queries';
import { connectEvents, startEventStream, type ConnectionStatus } from './events';

export function useWorkspaceEvents(userID: string) {
  const queryClient = useQueryClient();
  const [status, setStatus] = useState<ConnectionStatus>('connecting');

  useEffect(() => {
    const refresh = () => void queryClient.invalidateQueries({ refetchType: 'active' });
    setStatus('connecting');
    return startEventStream(connectEvents, {
      status: setStatus,
      opened(reconnected) {
        if (reconnected) refresh();
      },
      ended() {
        void endSession(queryClient, userID);
      },
      event({ event, data }) {
        if (event === 'resync.required') refresh();
        if (event === 'job.updated') void queryClient.invalidateQueries({ queryKey: ['jobs'] });
        if (event === 'item.changed' || event === 'sync.status') {
          let pillar: unknown;
          try {
            pillar = JSON.parse(data)?.pillar;
          } catch {
            return;
          }
          if (typeof pillar === 'string') {
            void queryClient.invalidateQueries({ queryKey: [pillar] });
            if (pillar === 'drive') void queryClient.invalidateQueries({ queryKey: ['notes'] });
            if (pillar === 'notes') void queryClient.invalidateQueries({ queryKey: ['drive'] });
          }
        }
      },
    });
  }, [queryClient, userID]);
  return status;
}
