import { createContext, useContext, useEffect, useMemo, useRef, useSyncExternalStore } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { endSession } from '../api/queries';
import {
  createWorkspaceEventDispatcher,
  type SessionEndedInfo,
  type WorkspaceEventDispatcher,
} from './dispatcher';
import type { ConnectionStatus } from './events';

const WorkspaceEventDispatcherContext = createContext<WorkspaceEventDispatcher | null>(null);

export const WorkspaceEventsProvider = WorkspaceEventDispatcherContext.Provider;

export function useWorkspaceEventDispatcher(): WorkspaceEventDispatcher | null {
  return useContext(WorkspaceEventDispatcherContext);
}

export interface UseWorkspaceEventsOptions {
  readonly onSessionEnded?: (info: SessionEndedInfo) => void;
  readonly onCloseExternalHandles?: () => void;
  readonly onCacheDisabledWipe?: (generation: number, disableCache: boolean) => void;
}

export function useWorkspaceEvents(
  userID: string,
  options?: UseWorkspaceEventsOptions,
): {
  status: ConnectionStatus;
  dispatcher: WorkspaceEventDispatcher;
} {
  const queryClient = useQueryClient();
  const optionsRef = useRef(options);
  optionsRef.current = options;

  const dispatcher = useMemo(
    () =>
      createWorkspaceEventDispatcher({
        userID,
        queryClient,
        onSessionEnded: (info) => {
          if (optionsRef.current?.onSessionEnded) {
            optionsRef.current.onSessionEnded(info);
          } else {
            void endSession(queryClient, userID);
          }
        },
        onCloseExternalHandles: () => optionsRef.current?.onCloseExternalHandles?.(),
        onCacheDisabledWipe: (gen, disableCache) => optionsRef.current?.onCacheDisabledWipe?.(gen, disableCache),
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
