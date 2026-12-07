/*
 * Lightweight Workspace shell stub for the floating Task List and Header toggle.
 *
 * Renders the minimized bottom-right bar and the Workspace Header toggle without
 * loading task-float.tsx, quick-add.tsx, task-dialog.tsx, or tasks.css.
 * Lazy-loads TaskFloatSurface (which hosts the docked/expanded list, TaskDialogHost,
 * phone quick-add dialog, and AddToTaskPickerHost) as soon as any mount trigger fires.
 */
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useLocation, useNavigate } from '@tanstack/react-router';
import { ExternalLink, ListTodo, Maximize2, SquareKanban, X } from 'lucide-react';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { preferencesQuery } from '../api/queries';
import { Tip } from '../components/ui/icon-button';
import { LazyBoundary, lazyComponent } from '../components/ui/lazy-boundary';
import { showToast } from '../components/ui/toast';
import { useCompose } from '../mail/compose/store';
import { useMediaQuery } from '../notes/use-media-query';
import type { HeaderSlotProps } from '../shell/header-slots';
import { shortcutBinding } from '../shortcuts/registry';
import { taskCountsQuery, useTasksTimezone } from './api/counts';
import {
  floatChannel,
  getPopoutWindow,
  isPopoutChannelMessage,
  isTasksPath,
  NARROW_COMPOSE_MEDIA_QUERY,
  nextToggleOutcome,
  PHONE_MEDIA_QUERY,
  postFloatMessage,
  requestToggleTaskList,
  setPopoutWindow,
  shouldMountTaskFloatSurface,
  useSaveFloatPreferences,
  useTaskFloatStore,
  type FloatChannelMessage,
} from './task-float-store';
import './task-float.css';

const LazyTaskFloatSurface = lazyComponent(() => import('./task-float'));

export function useInTasks(): boolean {
  return useLocation({ select: (location) => isTasksPath(location.pathname) });
}

/**
 * Workspace Header toggle button (checklist icon with today count) between
 * `+ New` and Notification Bell. Hidden inside `/tasks` and on phones (< 768px).
 */
export function TaskListToggle({ user, shortcuts }: HeaderSlotProps) {
  const inTasks = useInTasks();
  const isPhone = useMediaQuery(PHONE_MEDIA_QUERY);
  const timezone = useTasksTimezone(user.id);
  const { data: prefs } = useQuery(preferencesQuery(user.id));
  const shownOverride = useTaskFloatStore((s) => s.shownOverride);
  const view = useTaskFloatStore((s) => s.view);
  const { data: counts } = useQuery({
    ...taskCountsQuery(user.id, timezone),
    enabled: !inTasks && !isPhone,
  });

  if (inTasks) return null;

  const shown = shownOverride ?? prefs?.tasks_float_shown ?? true;
  const pressed = shown && view !== 'minimized';
  const count = counts?.today_count ?? 0;
  const binding = shortcutBinding('shell.toggleWorkbench', shortcuts);
  const countLabel = count > 99 ? '99+' : String(count);
  const ariaLabel = count > 0 ? `Task List, ${count} due today` : 'Task List';

  return (
    <Tip side="bottom" label="Task List" shortcut={binding}>
      <button
        type="button"
        className="task-list-toggle"
        data-testid="task-list-toggle"
        aria-pressed={pressed}
        aria-label={ariaLabel}
        onClick={() => requestToggleTaskList()}
      >
        <span className="task-list-toggle-circle" aria-hidden="true">
          <ListTodo size={16} strokeWidth={1.6} aria-hidden="true" />
          {count > 0 && (
            <span className="task-list-toggle-count" data-testid="task-list-toggle-count">
              {countLabel}
            </span>
          )}
        </span>
      </button>
    </Tip>
  );
}

/**
 * Mounted once in WorkspaceChrome. Keeps the initial shell bundle lightweight
 * while rendering the minimized bar, maintaining BroadcastChannel pop-out sync
 * and composer auto-fold coordination, and lazy-loading TaskFloatSurface on
 * demand when any of the mount triggers activates.
 */
export function TaskFloatBar({ userID }: { userID: string }) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const pathname = useLocation({ select: (location) => location.pathname });
  const inTasks = isTasksPath(pathname);
  const isPhone = useMediaQuery(PHONE_MEDIA_QUERY);
  const isNarrowForCompose = useMediaQuery(NARROW_COMPOSE_MEDIA_QUERY);

  const view = useTaskFloatStore((s) => s.view);
  const setView = useTaskFloatStore((s) => s.setView);
  const expandStore = useTaskFloatStore((s) => s.expand);
  const popoutOpen = useTaskFloatStore((s) => s.popoutOpen);
  const setPopoutOpen = useTaskFloatStore((s) => s.setPopoutOpen);
  const openTaskRef = useTaskFloatStore((s) => s.openTaskRef);
  const setOpenTaskRef = useTaskFloatStore((s) => s.setOpenTaskRef);
  const shownOverride = useTaskFloatStore((s) => s.shownOverride);
  const setShownOverride = useTaskFloatStore((s) => s.setShownOverride);
  const toggleRequest = useTaskFloatStore((s) => s.toggleRequest);
  const requestFocusQuickAdd = useTaskFloatStore((s) => s.requestFocusQuickAdd);
  const clearFocusQuickAddRequest = useTaskFloatStore((s) => s.clearFocusQuickAddRequest);
  const broadcastTriggered = useTaskFloatStore((s) => s.broadcastTriggered);
  const markBroadcastTriggered = useTaskFloatStore((s) => s.markBroadcastTriggered);
  const addToTaskPickerOpen = useTaskFloatStore((s) => s.addToTaskPickerOpen);
  const setAddToTaskPickerOpen = useTaskFloatStore((s) => s.setAddToTaskPickerOpen);
  const quickAddRequest = useTaskFloatStore((s) => s.quickAddRequest);
  const phoneQuickAddOpen = useTaskFloatStore((s) => s.phoneQuickAddOpen);
  const closePhoneQuickAdd = useTaskFloatStore((s) => s.closePhoneQuickAdd);

  const composeSession = useCompose((s) => s.session);
  const composeView = useCompose((s) => s.view);

  const { data: prefs } = useQuery(preferencesQuery(userID));
  const savePrefs = useSaveFloatPreferences(userID, (err) => {
    showToast({
      message: 'Could not save Task List setting',
      detail: err instanceof Error ? err.message : undefined,
      tone: 'error',
    });
  });

  const timezone = useTasksTimezone(userID);
  const countsQuery = useQuery({
    ...taskCountsQuery(userID, timezone),
    enabled: !inTasks && !isPhone,
  });
  const todayCount = countsQuery.data?.today_count ?? 0;

  // Hydrate per-device localStorage view state before first paint so a stored
  // docked/expanded view triggers TaskFloatSurface immediately without flashing.
  useLayoutEffect(() => {
    useTaskFloatStore.getState().hydrateUser(userID);
  }, [userID]);

  // Clear store-level overlays & pending focus requests on route change even if
  // TaskFloatSurface is still loading or not yet mounted.
  const prevPathnameRef = useRef(pathname);
  useEffect(() => {
    if (prevPathnameRef.current === pathname) return;
    prevPathnameRef.current = pathname;
    if (useTaskFloatStore.getState().openTaskRef !== null) {
      setOpenTaskRef(null);
    }
    if (useTaskFloatStore.getState().phoneQuickAddOpen) {
      closePhoneQuickAdd();
    }
    if (useTaskFloatStore.getState().addToTaskPickerOpen) {
      setAddToTaskPickerOpen(false);
    }
    clearFocusQuickAddRequest();
  }, [clearFocusQuickAddRequest, closePhoneQuickAdd, pathname, setAddToTaskPickerOpen, setOpenTaskRef]);

  // Cross-tab BroadcastChannel sync with /tasks/float pop-out window.
  useEffect(() => {
    const channel = floatChannel;
    if (!channel) return;
    const onMessage = (event: MessageEvent<unknown>) => {
      const msg = event.data as Partial<FloatChannelMessage> | null;
      if (!msg || typeof msg !== 'object' || msg.userID !== userID || !msg.type) return;
      if (msg.type === 'prefs-updated') {
        void queryClient.invalidateQueries({ queryKey: preferencesQuery(userID).queryKey });
        return;
      }
      if (isPopoutChannelMessage(msg.type)) {
        markBroadcastTriggered();
      }
      if (msg.type === 'popout-opened' || msg.type === 'popout-pong') {
        setPopoutOpen(true);
      } else if (msg.type === 'popout-closed') {
        setPopoutWindow(null);
        setPopoutOpen(false);
      }
    };
    channel.addEventListener('message', onMessage);
    postFloatMessage({ type: 'popout-ping', userID });
    return () => {
      channel.removeEventListener('message', onMessage);
    };
  }, [markBroadcastTriggered, queryClient, setPopoutOpen, userID]);

  const shown = shownOverride ?? prefs?.tasks_float_shown ?? true;
  const composeDockedOpen =
    composeSession !== null &&
    composeSession.placement === 'docked' &&
    composeView === 'docked';
  const autoFolded = isNarrowForCompose && composeDockedOpen && view === 'docked';
  const isVisible = !inTasks && !isPhone && shown && !popoutOpen;

  const persistShown = useCallback(
    (nextShown: boolean) => {
      setShownOverride(nextShown);
      savePrefs.mutate({ tasks_float_shown: nextShown });
    },
    [savePrefs, setShownOverride],
  );

  // Handle `]` shortcut and Workspace Header toggle requests regardless of whether
  // TaskFloatSurface has lazy-loaded yet.
  const lastToggleRef = useRef(toggleRequest);
  useEffect(() => {
    if (toggleRequest === lastToggleRef.current) return;
    lastToggleRef.current = toggleRequest;
    if (inTasks || isPhone) return;

    if (popoutOpen) {
      const popup = getPopoutWindow();
      if (popup?.closed) {
        setPopoutWindow(null);
        setPopoutOpen(false);
      } else {
        postFloatMessage({ type: 'focus-quick-add', userID });
        popup?.focus();
        return;
      }
    }

    const currentShown = useTaskFloatStore.getState().shownOverride ?? prefs?.tasks_float_shown ?? true;
    const currentView = useTaskFloatStore.getState().view;
    const outcome = nextToggleOutcome(currentShown, currentView);

    if (outcome.nextView !== currentView) {
      setView(outcome.nextView, userID);
    }
    if (outcome.nextShown !== currentShown) {
      persistShown(outcome.nextShown);
    }
    if (outcome.focusQuickAdd) {
      if (isNarrowForCompose && composeDockedOpen) {
        useCompose.getState().setView('minimized');
      }
      requestFocusQuickAdd();
    }
  }, [
    composeDockedOpen,
    inTasks,
    isNarrowForCompose,
    isPhone,
    persistShown,
    popoutOpen,
    prefs?.tasks_float_shown,
    requestFocusQuickAdd,
    setPopoutOpen,
    setView,
    toggleRequest,
    userID,
  ]);

  const handleRestoreFromBar = useCallback(() => {
    if (isNarrowForCompose && composeDockedOpen) {
      useCompose.getState().setView('minimized');
    }
    setView('docked', userID);
    requestFocusQuickAdd();
  }, [composeDockedOpen, isNarrowForCompose, requestFocusQuickAdd, setView, userID]);

  const handleExpandFromBar = useCallback(() => {
    expandStore(userID);
    requestFocusQuickAdd();
  }, [expandStore, requestFocusQuickAdd, userID]);

  const handlePopOut = useCallback(() => {
    const popup = window.open('/tasks/float', 'outpost-tasks-float', 'popup,width=420,height=640');
    if (!popup) {
      showToast({
        message: 'Your browser blocked the new window. Allow pop-ups for Outpost and try again.',
        tone: 'error',
      });
      return;
    }
    setPopoutWindow(popup);
    setPopoutOpen(true);
    try {
      popup.addEventListener('beforeunload', () => {
        if (getPopoutWindow() === popup) setPopoutWindow(null);
        setPopoutOpen(false);
      });
    } catch {
      // BroadcastChannel handles closing if cross-context listener fails.
    }
  }, [setPopoutOpen]);

  const handleOpenBoard = useCallback(() => {
    void navigate({ to: '/tasks' });
  }, [navigate]);

  const handleBarKeyDown = useCallback((event: React.KeyboardEvent<HTMLElement>) => {
    if (event.key !== 'Escape' || event.defaultPrevented || event.nativeEvent.isComposing) return;
    event.preventDefault();
    document.getElementById('workspace-main')?.focus();
  }, []);

  const shouldMountNow = shouldMountTaskFloatSurface({
    inTasks,
    isPhone,
    shown,
    popoutOpen,
    view,
    openTaskRef,
    quickAddRequest,
    phoneQuickAddOpen,
    broadcastTriggered,
    addToTaskPickerOpen,
  });

  const [surfaceMounted, setSurfaceMounted] = useState(false);
  const prevUserIDRef = useRef(userID);
  useEffect(() => {
    if (prevUserIDRef.current !== userID) {
      prevUserIDRef.current = userID;
      setSurfaceMounted(shouldMountNow);
      return;
    }
    if (shouldMountNow && !surfaceMounted) {
      setSurfaceMounted(true);
    }
  }, [shouldMountNow, surfaceMounted, userID]);

  const mountSurface = surfaceMounted || shouldMountNow;

  const minimizedBar = isVisible ? (
    <section
      className="task-float"
      data-testid="task-float"
      data-view="minimized"
      data-folded={autoFolded ? 'true' : undefined}
      aria-label="Task List"
      onKeyDown={handleBarKeyDown}
    >
      <header className="task-float-header">
        <button
          type="button"
          className="task-float-bar"
          data-testid="task-float-bar"
          onClick={handleRestoreFromBar}
        >
          <ListTodo size={14} className="task-float-header-icon" aria-hidden="true" />
          <span className="task-float-bar-label">Tasks · {todayCount} today</span>
        </button>

        <div className="task-float-actions">
          {!autoFolded && (
            <>
              <Tip side="top" label="Expand">
                <button
                  type="button"
                  className="icon-button"
                  data-testid="task-float-expand"
                  aria-label="Expand"
                  onClick={handleExpandFromBar}
                >
                  <Maximize2 size={14} aria-hidden="true" />
                </button>
              </Tip>
              <Tip side="top" label="Pop out">
                <button
                  type="button"
                  className="icon-button"
                  data-testid="task-float-popout"
                  aria-label="Pop out"
                  onClick={handlePopOut}
                >
                  <ExternalLink size={14} aria-hidden="true" />
                </button>
              </Tip>
              <Tip side="top" label="Open Board">
                <button
                  type="button"
                  className="icon-button"
                  data-testid="task-float-open-board"
                  aria-label="Open Board"
                  onClick={handleOpenBoard}
                >
                  <SquareKanban size={14} aria-hidden="true" />
                </button>
              </Tip>
            </>
          )}

          <Tip side="top" label="Hide Task List">
            <button
              type="button"
              className="icon-button"
              data-testid="task-float-hide"
              aria-label="Hide Task List"
              onClick={() => persistShown(false)}
            >
              <X size={14} aria-hidden="true" />
            </button>
          </Tip>
        </div>
      </header>
    </section>
  ) : null;

  if (mountSurface) {
    // Only keep the minimized bar as Suspense fallback when the float is actually
    // minimized (or auto-folded), so a saved docked/expanded view never flashes as
    // a bottom-right bar before jumping open.
    const suspenseFallback = view === 'minimized' || autoFolded ? minimizedBar : null;
    const resetKey = `${view}:${openTaskRef ?? ''}:${quickAddRequest?.id ?? ''}:${phoneQuickAddOpen}:${addToTaskPickerOpen}`;
    return (
      <LazyBoundary
        label="Task List"
        fallback={suspenseFallback}
        errorFallback={minimizedBar}
        resetKey={resetKey}
        onError={() => {
          useTaskFloatStore.setState({
            view: 'minimized',
            openTaskRef: null,
            quickAddRequest: null,
            phoneQuickAddOpen: false,
            addToTaskPickerOpen: false,
          });
        }}
      >
        <LazyTaskFloatSurface userID={userID} mode="in-tab" />
      </LazyBoundary>
    );
  }

  return minimizedBar;
}
