import { createContext, useContext, useEffect, useMemo, useSyncExternalStore } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { endSession } from '../api/queries';
import { createWorkspaceEventDispatcher, type WorkspaceEventDispatcher } from './dispatcher';
import type { ConnectionStatus } from './events';

const WorkspaceEventDispatcherContext = createContext<WorkspaceEventDispatcher | null>(null);

export const WorkspaceEventsProvider = WorkspaceEventDispatcherContext.Provider;

export function useWorkspaceEventDispatcher(): WorkspaceEventDispatcher | null {
  return useContext(WorkspaceEventDispatcherContext);
}

export function useWorkspaceEvents(userID: string): {
  status: ConnectionStatus;
  dispatcher: WorkspaceEventDispatcher;
} {
  const queryClient = useQueryClient();
  const dispatcher = useMemo(
    () =>
      createWorkspaceEventDispatcher({
        userID,
        queryClient,
        onSessionEnded: () => {
          void endSession(queryClient, userID);
        },
      }),
    [queryClient, userID],
  );

  const status = useSyncExternalStore(
    dispatcher.subscribeStatus,
    dispatcher.getStatus,
    dispatcher.getStatus,
  );

  useEffect(() => {
    dispatcher.start();
    return () => dispatcher.stop();
  }, [dispatcher]);

  return { status, dispatcher };
}
