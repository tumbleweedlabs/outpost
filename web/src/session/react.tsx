import { createContext, useContext, useEffect, useRef, useSyncExternalStore } from 'react';
import type { SyncRole, WorkspaceSession } from './ports';

const WorkspaceSessionContext = createContext<WorkspaceSession | null>(null);

export const WorkspaceSessionProvider = WorkspaceSessionContext.Provider;

const noopSubscribe = () => () => {};
const defaultIsLeader = () => true;
const defaultRole = (): SyncRole => 'leader';

export function useWorkspaceSession(): WorkspaceSession | null {
  return useContext(WorkspaceSessionContext);
}

/**
 * Returns whether the current tab is the active sync leader for the mounted
 * Workspace session. Defaults to `true` outside a provider so standalone
 * component unit tests remain unaffected.
 */
export function useIsSyncLeader(): boolean {
  const session = useContext(WorkspaceSessionContext);
  const subscribe = session ? session.subscribe : noopSubscribe;
  const getSnapshot = session ? session.isLeader : defaultIsLeader;
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/**
 * Returns the current tab's sync role (`'leader' | 'follower' | 'suspended'`).
 * Defaults to `'leader'` outside a provider so standalone component unit tests
 * remain unaffected.
 */
export function useSyncRole(): SyncRole {
  const session = useContext(WorkspaceSessionContext);
  const subscribe = session ? session.subscribe : noopSubscribe;
  const getSnapshot = session ? session.getRole : defaultRole;
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/**
 * Subscribes to live Note refresh signals for `itemID` on the active
 * `WorkspaceSession` (no-op when outside a provider or when `itemID` is empty).
 */
export function useNoteRefresh(
  itemID: string | null | undefined,
  onRefresh: (reconnect: boolean) => void,
): void {
  const session = useContext(WorkspaceSessionContext);
  const onRefreshRef = useRef(onRefresh);
  onRefreshRef.current = onRefresh;

  useEffect(() => {
    if (!session || !itemID) return;
    return session.subscribeNoteRefresh(itemID, (reconnect) => {
      onRefreshRef.current(reconnect);
    });
  }, [itemID, session]);
}
