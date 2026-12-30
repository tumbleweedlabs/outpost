import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Outlet, useLocation, useNavigate } from '@tanstack/react-router';
import { WifiOff } from 'lucide-react';
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { forgetHiddenNotices } from '../admin/hidden-notices';
import { StepUpProvider } from '../account/step-up';
import { apiClient, registerUnauthorizedHandler } from '../api/client';
import {
  endSession,
  instanceQuery,
  preferencesQuery,
  profileQuery,
  useCapabilities,
} from '../api/queries';
import {
  clearBrowserCachePolicy,
  clearUserLocalStorage,
  getActiveUserCacheStore,
  isSyncLeaderForUser,
  registerSessionWipeTrigger,
  runWorkspaceCacheDisabledWipe,
  runWorkspaceTerminalWipe,
  setBrowserCachePolicy,
  syncDisabledBrowserCacheOnDisk,
  useWorkspaceCacheHydration,
  type TerminalWipeReason,
} from '../cache/use-cache-hydration';
import { CalendarReminderToasts } from '../calendar/reminder-toasts';
import { useSyncServerAppearance } from '../appearance/use-appearance';
import { DriveUploads } from '../drive/uploads';
import { resolveTimeZone } from '../lib/date-time';
import { MailLiveHost, mailTabTitle } from '../mail/live-mail';
import { MailDockedComposerMount, useMailShellSlots } from '../mail/shell-slots';
import { useNotificationDismissalSync } from '../notifications/dismissals';
import { useSyncWebPushSubscription } from '../notifications/web-push';
import { useWorkspaceEvents, WorkspaceEventsProvider } from '../realtime/use-workspace-events';
import { validateNext } from '../routing/next';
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
  return <WorkspaceChrome key={user.id} user={user} />;
}

function WorkspaceChrome({ user }: { user: User }) {
  const isSharedDevice = Boolean(user.session?.shared_device);
  if (isSharedDevice) {
    setBrowserCachePolicy(user.id, false);
  }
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
  const cacheHydrationReady = useWorkspaceCacheHydration(user.id, activeCoreApp, queryClient);
  const [lastUrlByApp, setLastUrlByApp] = useState<LastUrlByApp>(() =>
    recordLastAppUrl({}, activeCoreAppMatch),
  );
  const nextLastUrlByApp = recordLastAppUrl(lastUrlByApp, activeCoreAppMatch);
  if (nextLastUrlByApp !== lastUrlByApp) {
    setLastUrlByApp(nextLastUrlByApp);
  }
  const lastUrlByAppRef = useRef(nextLastUrlByApp);
  lastUrlByAppRef.current = nextLastUrlByApp;
  const activeCoreAppRef = useRef(activeCoreApp);
  activeCoreAppRef.current = activeCoreApp;
  const currentPillar = pillars.find(
    (pillar) => path === pillar.path || path.startsWith(pillar.path + '/'),
  );
  const currentPillarApp = currentPillar ? coreAppForPillarPath(currentPillar.path) : null;
  const liveActiveCoreApp =
    activeCoreApp !== null && currentPillarApp === activeCoreApp ? activeCoreApp : null;
  const liveActiveCoreAppRef = useRef<CoreAppId | null>(liveActiveCoreApp);
  liveActiveCoreAppRef.current = liveActiveCoreApp;
  const dispatcherRef = useRef<ReturnType<typeof useWorkspaceEvents>['dispatcher'] | null>(null);
  const runTerminalWipe = useCallback(
    (
      reason: TerminalWipeReason,
      opts?: {
        readonly fromSiblingTab?: boolean;
        readonly remoteGeneration?: number;
        readonly skipEndSession?: boolean;
        readonly keepSyncRunning?: boolean;
      },
    ) =>
      runWorkspaceTerminalWipe({
        userID: user.id,
        reason,
        fromSiblingTab: opts?.fromSiblingTab,
        remoteGeneration: opts?.remoteGeneration,
        onLocalCleanup: () => {
          if (!opts?.keepSyncRunning) dispatcherRef.current?.stop();
          clearAllDraftsForUser(user.id);
          forgetHiddenNotices();
        },
        onEndSession: opts?.skipEndSession ? undefined : () => endSession(queryClient, user.id),
      }),
    [queryClient, user.id],
  );
  const cacheWipedRef = useRef(false);
  const cacheWasOnRef = useRef(false);
  const pendingDisableWipeRef = useRef<Promise<unknown> | null>(null);
  const cacheDisableFenceRef = useRef<{ capsUpdatedAt: number; prefsUpdatedAt: number } | null>(
    null,
  );
  const latestPolicyUpdatedAtRef = useRef({ capsUpdatedAt: 0, prefsUpdatedAt: 0 });
  const [cachePolicySyncTick, setCachePolicySyncTick] = useState(0);
  const { status, dispatcher } = useWorkspaceEvents(user.id, {
    onSessionEnded: ({ reason, fromSiblingTab, remoteGeneration }) => {
      void runTerminalWipe(reason, { fromSiblingTab, remoteGeneration });
    },
    onCacheDisabledWipe: (_generation, disableCache) => {
      if (disableCache) {
        cacheWipedRef.current = true;
        cacheDisableFenceRef.current = { ...latestPolicyUpdatedAtRef.current };
        setBrowserCachePolicy(user.id, false);
        const store = getActiveUserCacheStore();
        if (store?.userID === user.id) store.setDisabled(true);
      }
      clearUserLocalStorage(user.id, { includeSharedKeys: true, clearMemoryDrafts: !disableCache });
      if (dispatcherRef.current?.isLeader()) {
        const wipePromise = runWorkspaceCacheDisabledWipe({
          userID: user.id,
          disableCache,
        }).catch(() => undefined);
        if (disableCache) {
          pendingDisableWipeRef.current = wipePromise;
          void wipePromise.finally(() => {
            if (pendingDisableWipeRef.current === wipePromise) {
              pendingDisableWipeRef.current = null;
            }
            setCachePolicySyncTick((n) => n + 1);
          });
        }
      }
    },
  });
  dispatcherRef.current = dispatcher;

  // Lazy-load the coordinated leader-tab background warm-up scheduler after
  // first paint so it stays completely out of the initial /mail & entry JS bundles.
  const [warmupResetTick, setWarmupResetTick] = useState(0);
  const warmupRef = useRef<{ stop(): void; notifyNavigation(app: CoreAppId | null): void } | null>(
    null,
  );
  useEffect(() => {
    if (!cacheHydrationReady) return;
    let cancelled = false;
    let rafId: number | null = null;
    let timerId: ReturnType<typeof setTimeout> | null = null;
    let booted = false;
    const boot = () => {
      if (booted || cancelled) return;
      booted = true;
      rafId = null;
      timerId = null;
      void import('../cache/warmup')
        .then(({ createWarmupScheduler }) => {
          if (cancelled) return;
          const scheduler = createWarmupScheduler({
            userID: user.id,
            queryClient,
            activeApp: activeCoreAppRef.current,
            dispatcher,
          });
          warmupRef.current = scheduler;
          scheduler.start();
        })
        .catch(() => undefined);
    };
    const isHidden = typeof document !== 'undefined' && document.hidden;
    const onVisibilityChange = () => {
      if (typeof document !== 'undefined' && document.hidden && !booted) {
        if (
          rafId !== null &&
          typeof window !== 'undefined' &&
          typeof window.cancelAnimationFrame === 'function'
        ) {
          window.cancelAnimationFrame(rafId);
          rafId = null;
        }
        timerId = setTimeout(boot, 0);
      }
    };
    if (
      !isHidden &&
      typeof window !== 'undefined' &&
      typeof window.requestAnimationFrame === 'function'
    ) {
      rafId = window.requestAnimationFrame(boot);
      if (typeof document !== 'undefined') {
        document.addEventListener('visibilitychange', onVisibilityChange);
      }
    } else {
      timerId = setTimeout(boot, 0);
    }
    return () => {
      cancelled = true;
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibilityChange);
      }
      if (
        rafId !== null &&
        typeof window !== 'undefined' &&
        typeof window.cancelAnimationFrame === 'function'
      ) {
        window.cancelAnimationFrame(rafId);
      }
      if (timerId !== null) clearTimeout(timerId);
      warmupRef.current?.stop();
      warmupRef.current = null;
    };
  }, [cacheHydrationReady, dispatcher, queryClient, user.id, warmupResetTick]);

  // Immediately yield/abort in-flight background warm-up fetches on navigation
  // and re-prioritize the newly active App after frame 1.
  const prevWarmupNavRef = useRef<string | null>(null);
  useEffect(() => {
    const navKey = `${activeCoreApp ?? ''}|${scrollResetKey}`;
    if (prevWarmupNavRef.current === null) {
      prevWarmupNavRef.current = navKey;
      return;
    }
    if (prevWarmupNavRef.current === navKey) return;
    prevWarmupNavRef.current = navKey;
    warmupRef.current?.notifyNavigation(activeCoreApp);
  }, [activeCoreApp, scrollResetKey]);
  useEffect(
    () =>
      registerUnauthorizedHandler(() => {
        void runTerminalWipe('http_401');
      }),
    [runTerminalWipe],
  );
  useEffect(
    () =>
      registerSessionWipeTrigger(user.id, async (reason) => {
        await runTerminalWipe((reason as TerminalWipeReason) || 'sign_out');
      }),
    [runTerminalWipe, user.id],
  );
  const { data: capabilities, dataUpdatedAt: capsUpdatedAt } = useCapabilities(user.id);
  useSyncWebPushSubscription(user.id);
  useNotificationDismissalSync(user.id);
  const { data: prefs, dataUpdatedAt: prefsUpdatedAt } = useQuery(preferencesQuery(user.id));
  latestPolicyUpdatedAtRef.current = { capsUpdatedAt, prefsUpdatedAt };

  const cacheOff =
    isSharedDevice ||
    capabilities?.features.browser_cache === false ||
    prefs?.browser_cache_effective === false ||
    prefs?.browser_cache_enabled === false;
  const cacheBothConfirmedOn =
    !isSharedDevice &&
    capabilities !== undefined &&
    prefs !== undefined &&
    capabilities.features.browser_cache !== false &&
    prefs.browser_cache_effective !== false &&
    prefs.browser_cache_enabled !== false;
  useEffect(() => {
    if (cacheOff) {
      cacheDisableFenceRef.current = null;
      setBrowserCachePolicy(user.id, false);
      const store = getActiveUserCacheStore();
      if (store?.userID === user.id) store.setDisabled(true);
      if (!cacheWipedRef.current) {
        cacheWipedRef.current = true;
        const transitioned = cacheWasOnRef.current;
        cacheWasOnRef.current = false;
        const syncWipe = syncDisabledBrowserCacheOnDisk(user.id, transitioned).catch(
          () => undefined,
        );
        pendingDisableWipeRef.current = syncWipe;
        void syncWipe.finally(() => {
          if (pendingDisableWipeRef.current === syncWipe) {
            pendingDisableWipeRef.current = null;
          }
        });
      }
      return;
    }
    if (!cacheBothConfirmedOn) return;
    // After a live `browser_cache.invalidated` disable event, keep caching off
    // on both leader and follower tabs until BOTH capabilities and preferences
    // have refetched past the event timestamp so stale pre-event query data
    // cannot briefly flip caching back on.
    const fence = cacheDisableFenceRef.current;
    if (fence && (capsUpdatedAt <= fence.capsUpdatedAt || prefsUpdatedAt <= fence.prefsUpdatedAt)) {
      return;
    }
    cacheDisableFenceRef.current = null;
    const pendingWipe = pendingDisableWipeRef.current;
    const store = getActiveUserCacheStore();
    const wasOff =
      cacheWipedRef.current || Boolean(store?.userID === user.id && store.isDisabled());
    if (pendingWipe) {
      let cancelled = false;
      void pendingWipe.finally(() => {
        if (!cancelled) setCachePolicySyncTick((n) => n + 1);
      });
      return () => {
        cancelled = true;
      };
    }
    cacheWipedRef.current = false;
    cacheWasOnRef.current = true;
    setBrowserCachePolicy(user.id, true);
    if (store?.userID === user.id && store.isDisabled()) store.setDisabled(false);
    if (wasOff) {
      let cancelled = false;
      if (store?.userID === user.id) {
        void import('../cache/runtime')
          .then(async (rt) => {
            await store.flush();
            if (cancelled || store.userID !== user.id || store.isDisabled()) return;
            await store.refreshAccounting();
            if (cancelled || store.userID !== user.id || store.isDisabled()) return;
            rt.flushQueryCacheToStore(queryClient, store, {
              isLeader: () => isSyncLeaderForUser(store.userID),
            });
          })
          .catch(() => undefined);
      }
      setWarmupResetTick((n) => n + 1);
      return () => {
        cancelled = true;
      };
    }
  }, [
    cacheBothConfirmedOn,
    cacheOff,
    cachePolicySyncTick,
    capsUpdatedAt,
    prefsUpdatedAt,
    queryClient,
    user.id,
  ]);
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
      clearBrowserCachePolicy(user.id);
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
        await runTerminalWipe('sign_out', { skipEndSession: true, keepSyncRunning: true });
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
      await runTerminalWipe('sign_out', { skipEndSession: true });
      return true;
    },
    onSuccess: (sessionEnded) => {
      if (sessionEnded) return endSession(queryClient, user.id);
    },
  });

  return (
    <WorkspaceEventsProvider value={dispatcher}>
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
                  <div role="status" className="connection-notice" data-testid="connection-status">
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
                  onExpired={() => runTerminalWipe('auth.expired')}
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
  );
}
