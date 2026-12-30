import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Outlet, useLocation, useNavigate } from '@tanstack/react-router';
import { WifiOff } from 'lucide-react';
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { forgetHiddenNotices } from '../admin/hidden-notices';
import { StepUpProvider } from '../account/step-up';
import { apiClient } from '../api/client';
import {
  endSession,
  instanceQuery,
  preferencesQuery,
  profileQuery,
  useCapabilities,
} from '../api/queries';
import { CalendarReminderToasts } from '../calendar/reminder-toasts';
import { useSyncServerAppearance } from '../appearance/use-appearance';
import { DriveUploads } from '../drive/uploads';
import { resolveTimeZone } from '../lib/date-time';
import { MailLiveHost, mailTabTitle } from '../mail/live-mail';
import { MailDockedComposerMount, useMailShellSlots } from '../mail/shell-slots';
import { useNotificationDismissalSync } from '../notifications/dismissals';
import { useSyncWebPushSubscription } from '../notifications/web-push';
import type { WorkspaceEventDispatcher } from '../realtime/dispatcher';
import { WorkspaceEventsProvider } from '../realtime/use-workspace-events';
import { validateNext } from '../routing/next';
import { workspaceSessionHost } from '../session/host';
import type { WorkspaceSession } from '../session/ports';
import { WorkspaceSessionProvider } from '../session/react';
import {
  configuredShortcuts,
  isSharedShortcutScope,
  type ShortcutActionId,
} from '../shortcuts/registry';
import { useShortcuts } from '../shortcuts/use-shortcuts';
import { ToastHost } from '../components/ui/toast';
import { openCompose } from '../mail/compose/store';
import { TaskReminderToasts } from '../tasks/reminder-toasts';
import { requestToggleWorkbench, useWorkbenchStore } from '../workbench/workbench-store';
import { WorkbenchStub } from '../workbench/workbench-stub';
import { AppActivityHost, useActiveCoreAppMatch } from './app-activity-host';
import type { CoreAppId } from './app-activity-context';
import {
  createPillarForPath,
  primaryCreateAction,
  runRegisteredCreateHandler,
  useCreateRegistry,
} from './create-actions';
import { clearAllDraftsForUser, useCrossPillarUnloadGuard } from './drafts';
import { flushHeldDeletes } from './held-deletes';
import {
  coreAppForPillarPath,
  recordLastAppUrl,
  resolveAppNavigationTarget,
  type LastUrlByApp,
} from './last-app-url';
import { usePhoneHeaderScroll } from './phone-header-scroll';
import { PillarSwitcher, type PillarPath, type SwitcherDirection } from './pillar-switcher';
import { pillars } from './pillars';
import { Rail } from './rail';
import { activePillarForPath } from './search-entries';
import { ShellShortcutActions, ShellShortcuts } from './shortcut-actions';
import { useShellState } from './state';
import { setUnloadGuardSuppressed } from './unload-guard';
import { WorkspaceHeader } from './workspace-header';
import type { components } from '../api/schema';

type User = components['schemas']['UserProfileResponse'];

const LazyMobileHandoffBar = lazy(() =>
  import('./mobile-handoff-bar').then((m) => ({ default: m.MobileHandoffBar })),
);

const LazySharedDeviceMonitor = lazy(() =>
  import('./shared-device-monitor').then((m) => ({ default: m.SharedDeviceMonitor })),
);

const LazyShortcutCard = lazy(() =>
  import('./shortcut-card').then((m) => ({ default: m.ShortcutCard })),
);

const LazyAdminNotices = lazy(() =>
  import('../admin/notices').then((m) => ({ default: m.AdminNotices })),
);

export function Workspace() {
  const { data: user } = useQuery(profileQuery);
  const navigate = useNavigate();
  const href = useLocation({ select: (location) => location.href });
  const lastWorkspaceURL = useRef(href);
  useEffect(() => {
    if (user) lastWorkspaceURL.current = href;
  }, [user, href]);
  useEffect(() => {
    if (user === null) {
      void navigate({
        to: '/login',
        search: { next: validateNext(lastWorkspaceURL.current) },
        replace: true,
      });
    }
  }, [user, navigate]);

  if (!user) return null;
  return <WorkspaceChrome key={`${user.id}:${Boolean(user.session?.shared_device)}`} user={user} />;
}

function WorkspaceChrome({ user }: { user: User }) {
  const isSharedDevice = Boolean(user.session?.shared_device);
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const path = useLocation({ select: (location) => location.pathname });
  const scrollResetKey = useLocation({
    select: (location) => `${location.pathname}${location.searchStr}`,
  });
  const headerRef = useRef<HTMLElement>(null);
  const mainRef = useRef<HTMLElement>(null);
  const phoneHeader = usePhoneHeaderScroll(headerRef, mainRef, scrollResetKey);
  const activeCoreAppMatch = useActiveCoreAppMatch();
  const activeCoreApp = activeCoreAppMatch?.app ?? null;

  // Open synchronously during render so Shared Device Sessions lock out
  // persistent browser storage before any child render or effect runs.
  // WorkspaceChrome itself never suspends before commit.
  const sessionEntryRef = useRef<{
    userID: string;
    isSharedDevice: boolean;
    queryClient: typeof queryClient;
    session: WorkspaceSession;
  } | null>(null);
  if (
    !sessionEntryRef.current ||
    sessionEntryRef.current.userID !== user.id ||
    sessionEntryRef.current.isSharedDevice !== isSharedDevice ||
    sessionEntryRef.current.queryClient !== queryClient
  ) {
    sessionEntryRef.current = {
      userID: user.id,
      isSharedDevice,
      queryClient,
      session: workspaceSessionHost.openSession({
        userID: user.id,
        initialActiveApp: activeCoreApp,
        isSharedDevice,
        transport: { queryClient },
        onLocalCleanup: () => {
          clearAllDraftsForUser(user.id);
          forgetHiddenNotices();
        },
        onEndSession: () => endSession(queryClient, user.id),
      }),
    };
  }
  const session = sessionEntryRef.current.session;
  const activeSessionRef = useRef<WorkspaceSession | null>(null);
  useEffect(() => {
    activeSessionRef.current = session;
    session.start();
    return () => {
      if (activeSessionRef.current === session) {
        activeSessionRef.current = null;
      }
      session.stop();
      // Defer disposal by a microtask so React 19 StrictMode's synchronous
      // unmount -> remount cycle reuses the same session without disposing it,
      // while a real unmount disposes the session immediately.
      queueMicrotask(() => {
        if (activeSessionRef.current !== session) {
          session.dispose();
        }
      });
    };
  }, [session]);

  const sessionSnapshot = useSyncExternalStore(
    session.subscribe,
    session.getSnapshot,
    session.getSnapshot,
  );
  const cacheHydrationReady = sessionSnapshot.hydrationReady;
  const status = sessionSnapshot.connectionStatus;

  // Temporary compatibility adapter for not-yet-migrated callers reading
  // `useWorkspaceEventDispatcher()` during Wave 6 migrations (#1674-#1678).
  const compatDispatcher = useMemo<WorkspaceEventDispatcher>(
    () => ({
      userID: session.userID,
      getStatus: session.getConnectionStatus,
      subscribeStatus: session.subscribe,
      getRole: session.getRole,
      isLeader: session.isLeader,
      subscribeRole: session.subscribe,
      broadcastCachePatch: () => {},
      subscribeCachePatch: () => () => {},
      broadcastCacheDisabledWipe: () => {},
      subscribeCacheDisabledWipe: () => () => {},
      subscribeNoteRefresh: session.subscribeNoteRefresh,
      start: () => {},
      stop: () => {},
    }),
    [session],
  );

  const [lastUrlByApp, setLastUrlByApp] = useState<LastUrlByApp>(() =>
    recordLastAppUrl({}, activeCoreAppMatch),
  );
  const nextLastUrlByApp = recordLastAppUrl(lastUrlByApp, activeCoreAppMatch);
  if (nextLastUrlByApp !== lastUrlByApp) {
    setLastUrlByApp(nextLastUrlByApp);
  }
  const lastUrlByAppRef = useRef(nextLastUrlByApp);
  lastUrlByAppRef.current = nextLastUrlByApp;
  const currentPillar = pillars.find(
    (pillar) => path === pillar.path || path.startsWith(pillar.path + '/'),
  );
  const currentPillarApp = currentPillar ? coreAppForPillarPath(currentPillar.path) : null;
  const liveActiveCoreApp =
    activeCoreApp !== null && currentPillarApp === activeCoreApp ? activeCoreApp : null;
  const liveActiveCoreAppRef = useRef<CoreAppId | null>(liveActiveCoreApp);
  liveActiveCoreAppRef.current = liveActiveCoreApp;

  // Immediately yield/abort in-flight background warm-up fetches on navigation
  // and re-prioritize the newly active App after frame 1.
  useEffect(() => {
    session.notifyNavigation(activeCoreApp, `${activeCoreApp ?? ''}|${scrollResetKey}`);
  }, [activeCoreApp, scrollResetKey, session]);

  const { data: capabilities, dataUpdatedAt: capsUpdatedAt } = useCapabilities(user.id);
  useSyncWebPushSubscription(user.id);
  useNotificationDismissalSync(user.id);
  const { data: prefs, dataUpdatedAt: prefsUpdatedAt } = useQuery(preferencesQuery(user.id));

  useEffect(() => {
    session.syncPolicy({
      isSharedDevice,
      capabilities,
      capsUpdatedAt,
      preferences: prefs,
      prefsUpdatedAt,
    });
  }, [capabilities, capsUpdatedAt, isSharedDevice, prefs, prefsUpdatedAt, session]);
  const shortcuts = useMemo(() => {
    const all = configuredShortcuts(prefs?.shortcuts);
    return user.is_admin ? all : all.filter(({ id }) => id !== 'nav.admin');
  }, [prefs?.shortcuts, user.is_admin]);
  const sidebarOpen = useShellState((s) => s.sidebarOpen);
  const shortcutCardOpen = useShellState((s) => s.shortcutCardOpen);
  const setShortcutCardOpen = useShellState((s) => s.setShortcutCardOpen);
  const toggleShortcutCard = useShellState((s) => s.toggleShortcutCard);
  const focusHeaderSearch = useShellState((s) => s.focusHeaderSearch);
  const setSidebarOpen = useShellState((s) => s.setSidebarOpen);
  const titleUnreadCount = useMailShellSlots((s) => s.titleUnreadCount);
  const openPillarSwitcherRef = useRef<((direction?: SwitcherDirection) => void) | null>(null);

  useSyncServerAppearance(prefs);
  useEffect(() => {
    const page = currentPillar?.title ?? (path.startsWith('/admin') ? 'Admin' : 'User Settings');
    document.title = mailTabTitle(page + ' | Outpost', titleUnreadCount);
  }, [currentPillar, path, titleUnreadCount]);
  useCrossPillarUnloadGuard(user.id);
  useEffect(() => {
    try {
      localStorage.removeItem(`outpost.notes.positions.${user.id}`);
    } catch {
      /* ignore */
    }
    setUnloadGuardSuppressed(false);
    return () => {
      setUnloadGuardSuppressed(false);
      setShortcutCardOpen(false);
      useMailShellSlots.getState().resetMailShellSlots();
      useWorkbenchStore.getState().reset(user.id);
      clearAllDraftsForUser(user.id);
    };
  }, [setShortcutCardOpen, user.id]);

  const navigateToCoreApp = useCallback(
    (targetApp: CoreAppId) => {
      const resolved = resolveAppNavigationTarget({
        targetApp,
        activeApp: liveActiveCoreAppRef.current,
        lastUrlByApp: lastUrlByAppRef.current,
        allowActiveReset: false,
      });
      if (!resolved) return;
      void navigate({
        to: resolved.to as never,
        search: resolved.search as never,
        resetScroll: resolved.resetScroll,
      });
    },
    [navigate],
  );

  const navigateFromPillarSwitcher = useCallback(
    (targetPath: PillarPath) => {
      navigateToCoreApp(coreAppForPillarPath(targetPath));
    },
    [navigateToCoreApp],
  );

  const onAction = useCallback(
    (action: ShortcutActionId) => {
      const target = pillars.find((pillar) => pillar.action === action);
      if (target) {
        navigateToCoreApp(coreAppForPillarPath(target.path));
        return;
      }
      switch (action) {
        case 'palette.open':
          focusHeaderSearch(null);
          break;
        case 'shell.newMenu':
          useCreateRegistry.getState().openCreateMenu();
          break;
        case 'shell.create': {
          const active = createPillarForPath(path);
          if (!active) break;
          const primary = primaryCreateAction(active);
          if (runRegisteredCreateHandler(primary.id)) break;
          if (primary.id === 'mail.compose') void openCompose();
          break;
        }
        case 'shell.cheatSheet':
          toggleShortcutCard();
          break;
        case 'shell.toggleWorkbench':
          requestToggleWorkbench();
          break;
        case 'shell.toggleSidebar':
          if (currentPillar) setSidebarOpen(!sidebarOpen);
          break;
        case 'shell.focusFilter':
          if (currentPillar) {
            focusHeaderSearch(activePillarForPath(path) ?? null);
          }
          break;
        case 'nav.switchPillar':
          openPillarSwitcherRef.current?.();
          break;
        case 'nav.settings':
          void navigate({ to: '/settings' });
          break;
        case 'nav.admin':
          if (user.is_admin) void navigate({ to: '/admin' });
          break;
      }
    },
    [
      currentPillar,
      focusHeaderSearch,
      navigate,
      navigateToCoreApp,
      path,
      setSidebarOpen,
      sidebarOpen,
      toggleShortcutCard,
      user.is_admin,
    ],
  );
  const shellShortcuts = useMemo(
    () => shortcuts.filter(({ scope }) => isSharedShortcutScope(scope)),
    [shortcuts],
  );
  // Stay registered on /calendar too so Global/Navigation shortcuts never go
  // dead while LazyCalendarPage loads; globalCoordinator merges Calendar's
  // higher-order registration into the same matcher once mounted.
  useShortcuts(onAction, false, shellShortcuts);

  const signOutForm = useRef<HTMLFormElement>(null);
  const signOut = useMutation({
    mutationFn: async () => {
      // Held deletes waiting on Undo across Pillars go now, while the session can send them.
      await flushHeldDeletes();
      const instance = await queryClient.ensureQueryData(instanceQuery);
      if (instance.oidc.available) {
        // Complete the atomic cross-tab terminal wipe BEFORE submitting the OIDC
        // logout form-POST so cached data and note-recovery drafts are wiped
        // before navigation (and sibling tabs wipe immediately). Keep the SSE
        // stream open briefly so a 204 (non-redirect) logout still ends this tab.
        setUnloadGuardSuppressed(true);
        await session.terminate('sign_out', { skipEndSession: true, keepSyncRunning: true });
        try {
          signOutForm.current?.requestSubmit();
        } catch (error) {
          setUnloadGuardSuppressed(false);
          await endSession(queryClient, user.id);
          throw error;
        }
        return false;
      }
      const { response } = await apiClient.POST('/api/v1/auth/logout', { redirect: 'manual' });
      if (!response.ok && response.status !== 401) {
        throw new Error('Could not sign out. Try again.');
      }
      await session.terminate('sign_out', { skipEndSession: true });
      return true;
    },
    onSuccess: (sessionEnded) => {
      if (sessionEnded) return endSession(queryClient, user.id);
    },
  });

  return (
    <WorkspaceSessionProvider value={session}>
      <WorkspaceEventsProvider value={compatDispatcher}>
        <StepUpProvider user={user}>
          <DriveUploads userID={user.id}>
            <div className="workspace" data-testid="workspace-shell">
              <a className="skip-link" href="#workspace-main">
                Skip to main content
              </a>
              <ShellShortcuts.Provider value={shortcuts}>
                <ShellShortcutActions.Provider value={onAction}>
                  <WorkspaceHeader
                    headerRef={headerRef}
                    phoneHidden={phoneHeader.hidden}
                    scrollSource={phoneHeader.scrollSource}
                    user={user}
                    path={path}
                    pillar={currentPillar}
                    shortcuts={shortcuts}
                    signingOut={signOut.isPending}
                    signOut={() => signOut.mutate()}
                  />
                  <Rail
                    userID={user.id}
                    shortcuts={shortcuts}
                    activeMatch={activeCoreAppMatch}
                    lastUrlByApp={nextLastUrlByApp}
                  />
                  <form ref={signOutForm} method="post" action="/api/v1/auth/logout" hidden />
                  <main id="workspace-main" ref={mainRef} className="workspace-main" tabIndex={-1}>
                    {typeof navigator !== 'undefined' && /Android/i.test(navigator.userAgent) && (
                      <Suspense fallback={null}>
                        <LazyMobileHandoffBar />
                      </Suspense>
                    )}
                    {user.is_admin && (
                      <Suspense fallback={null}>
                        <LazyAdminNotices userID={user.id} />
                      </Suspense>
                    )}
                    {cacheHydrationReady && (
                      <AppActivityHost userID={user.id} activeMatch={activeCoreAppMatch} />
                    )}
                    {activeCoreAppMatch === null ? (
                      <div className="app-activity-slot" data-activity-state="visible">
                        <Outlet />
                      </div>
                    ) : (
                      <Outlet />
                    )}
                    {signOut.error && (
                      <p className="connection-notice" role="alert">
                        {signOut.error.message}
                      </p>
                    )}
                    <div
                      role="status"
                      className="connection-notice"
                      data-testid="connection-status"
                    >
                      {status === 'reconnecting' && (
                        <>
                          <WifiOff size={15} aria-hidden="true" /> Reconnecting…
                        </>
                      )}
                    </div>
                  </main>
                </ShellShortcutActions.Provider>
                <WorkbenchStub userID={user.id} />
              </ShellShortcuts.Provider>
              <MailDockedComposerMount userID={user.id} />
              {capabilities?.features.mail && <MailLiveHost userID={user.id} />}
              {capabilities?.features.calendar && prefs && (
                <CalendarReminderToasts
                  userID={user.id}
                  timezone={resolveTimeZone(prefs.calendar_timezone)}
                  desktop={prefs.calendar_desktop_notifications}
                />
              )}
              {prefs && (
                <TaskReminderToasts
                  userID={user.id}
                  timezone={resolveTimeZone(prefs.calendar_timezone)}
                  desktop={prefs.tasks_desktop_notifications}
                />
              )}
              <ToastHost shortcuts={shortcuts} />
              {user.session?.shared_device && (
                <Suspense fallback={null}>
                  <LazySharedDeviceMonitor
                    userID={user.id}
                    session={user.session}
                    signingOut={signOut.isPending}
                    onSignOutNow={() => signOut.mutate()}
                    onExpired={() => session.terminate('auth.expired')}
                  />
                </Suspense>
              )}
              <PillarSwitcher
                userID={user.id}
                path={path}
                shortcuts={shortcuts}
                onOpen={() => setShortcutCardOpen(false)}
                onNavigatePillar={navigateFromPillarSwitcher}
                openManualRef={openPillarSwitcherRef}
              />
              {shortcutCardOpen && (
                <Suspense fallback={null}>
                  <LazyShortcutCard
                    shortcuts={shortcuts}
                    path={path}
                    close={() => setShortcutCardOpen(false)}
                  />
                </Suspense>
              )}
            </div>
          </DriveUploads>
        </StepUpProvider>
      </WorkspaceEventsProvider>
    </WorkspaceSessionProvider>
  );
}
