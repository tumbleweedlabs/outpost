import { useQuery } from '@tanstack/react-query';
import { useEffect, useMemo } from 'react';
import { preferencesQuery } from '../../api/queries';
import { applyAppearance } from '../../appearance/use-appearance';
import { ToastHost } from '../../components/ui/toast';
import { useWorkspaceEvents, WorkspaceEventsProvider } from '../../realtime/use-workspace-events';
import { configuredShortcuts } from '../../shortcuts/registry';
import { postFloatMessage } from '../task-float-store';
import { TaskFloatSurface } from './surface';

/** Standalone popped-out Task List window served at `/tasks/float`. */
export function TaskFloatWindow({ userID }: { userID: string }) {
  const { dispatcher } = useWorkspaceEvents(userID);
  const { data: prefs } = useQuery(preferencesQuery(userID));
  const shortcuts = useMemo(() => configuredShortcuts(prefs?.shortcuts), [prefs?.shortcuts]);

  useEffect(() => {
    if (prefs) applyAppearance({ theme: prefs.theme, mode: prefs.mode, surface: prefs.surface });
  }, [prefs]);

  useEffect(() => {
    document.title = 'Task List | Outpost';
    postFloatMessage({ type: 'popout-opened', userID });
    const onUnload = () => postFloatMessage({ type: 'popout-closed', userID });
    window.addEventListener('pagehide', onUnload);
    window.addEventListener('beforeunload', onUnload);
    return () => {
      window.removeEventListener('pagehide', onUnload);
      window.removeEventListener('beforeunload', onUnload);
      postFloatMessage({ type: 'popout-closed', userID });
    };
  }, [userID]);

  return (
    <WorkspaceEventsProvider value={dispatcher}>
      <TaskFloatSurface userID={userID} mode="window" />
      <ToastHost shortcuts={shortcuts} />
    </WorkspaceEventsProvider>
  );
}
