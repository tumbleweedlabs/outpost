import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Outlet, useLocation, useNavigate } from '@tanstack/react-router';
import { CalendarDays, Keyboard, PanelLeft, Pin, Settings, Shield, WifiOff } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef } from 'react';
import { forgetHiddenNotices } from '../admin/hidden-notices';
import { AdminNotices } from '../admin/notices';
import { StepUpProvider } from '../account/step-up';
import { apiClient } from '../api/client';
import { endSession, instanceQuery, preferencesQuery, profileQuery } from '../api/queries';
import { CalendarReminderToasts } from '../calendar/reminder-toasts';
import { applyAppearance } from '../appearance/use-appearance';
import { AdminStorageNotice } from '../admin/storage-usage';
import { DriveUploads, useDriveCapabilities } from '../drive/uploads';
import { MailLiveHost, mailTabTitle } from '../mail/live-mail';
import { MailDockedComposerMount, useMailShellSlots } from '../mail/shell-slots';
import { clearNoteDrafts } from '../notes/note-recovery';
import { useToday } from '../notes/today';
import { useWorkspaceEvents } from '../realtime/use-workspace-events';
import { validateNext } from '../routing/next';
import { WorkspaceStorageNotice } from '../settings/storage';
import { configuredShortcuts, shortcutBinding, type ShortcutActionId } from '../shortcuts/registry';
import { useShortcuts } from '../shortcuts/use-shortcuts';
import { ToastHost } from '../components/ui/toast';
import { CommandPalette, type PaletteEntry } from './overlays';
import { settingsControls, settingsSearchText, settingsSection, settingsSections } from '../settings/sections';
import { pillars } from './pillars';
import { Rail } from './rail';
import { ShellShortcutActions, ShellShortcuts } from './shortcut-actions';
import { ShortcutCard } from './shortcut-card';
import { useShellState } from './state';
import { WorkspaceHeader } from './workspace-header';
import type { components } from '../api/schema';
import { sendPendingDeletes } from '../calendar/pending-deletes';

type User = components['schemas']['UserProfileResponse'];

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
      void navigate({ to: '/login', search: { next: validateNext(lastWorkspaceURL.current) }, replace: true });
    }
  }, [user, navigate]);

  if (!user) return null;
  return <WorkspaceChrome key={user.id} user={user} />;
}

function WorkspaceChrome({ user }: { user: User }) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const path = useLocation({ select: (location) => location.pathname });
  const currentPillar = pillars.find((pillar) => path === pillar.path || path.startsWith(pillar.path + '/'));
  const status = useWorkspaceEvents(user.id);
  const { data: capabilities } = useDriveCapabilities(user.id);
  const today = useToday(user.id);
  const { data: prefs } = useQuery(preferencesQuery(user.id));
  const shortcuts = useMemo(() => configuredShortcuts(prefs?.shortcuts), [prefs?.shortcuts]);
  const sidebarOpen = useShellState((s) => s.sidebarOpen);
  const overlay = useShellState((s) => s.overlay);
  const setOverlay = useShellState((s) => s.setOverlay);
  const shortcutCardOpen = useShellState((s) => s.shortcutCardOpen);
  const setShortcutCardOpen = useShellState((s) => s.setShortcutCardOpen);
  const toggleShortcutCard = useShellState((s) => s.toggleShortcutCard);
  const setSidebarOpen = useShellState((s) => s.setSidebarOpen);
  const toggleRail = useShellState((s) => s.toggleRail);
  const titleUnreadCount = useMailShellSlots((s) => s.titleUnreadCount);

  useEffect(() => {
    if (prefs) applyAppearance({ theme: prefs.theme, mode: prefs.mode, surface: prefs.surface });
  }, [prefs]);
  useEffect(() => {
    const page = currentPillar?.title ?? (path.startsWith('/admin') ? 'Admin' : 'User Settings');
    document.title = mailTabTitle(page + ' | Outpost', titleUnreadCount);
  }, [currentPillar, path, titleUnreadCount]);
  useEffect(() => () => {
    setOverlay(null);
    setShortcutCardOpen(false);
    useMailShellSlots.getState().resetMailShellSlots();
  }, [setOverlay, setShortcutCardOpen]);

  const onAction = useCallback((action: ShortcutActionId) => {
    const target = pillars.find((pillar) => pillar.action === action);
    if (target) {
      void navigate({ to: target.path });
      return;
    }
    switch (action) {
      case 'palette.open': setOverlay('palette'); break;
      case 'shell.cheatSheet': toggleShortcutCard(); break;
      case 'shell.toggleRail': toggleRail(); break;
      case 'shell.toggleSidebar': if (currentPillar) setSidebarOpen(!sidebarOpen); break;
      case 'shell.focusFilter':
        if (currentPillar) {
          const existing = document.getElementById('pillar-filter');
          if (!existing || existing.closest('#pillar-sidebar')) setSidebarOpen(true);
          requestAnimationFrame(() => document.getElementById('pillar-filter')?.focus());
        }
        break;
      case 'nav.settings': void navigate({ to: '/settings' }); break;
    }
  }, [currentPillar, navigate, setOverlay, setSidebarOpen, sidebarOpen, toggleRail, toggleShortcutCard]);
  const shellShortcuts = useMemo(() => shortcuts.filter(({ scope }) => scope !== 'Drive' && scope !== 'Calendar'), [shortcuts]);
  // Calendar shares one matcher with the shell so chords like G D take
  // precedence over a single D when the prefix is active.
  useShortcuts(onAction, overlay !== null || currentPillar?.path === '/calendar', shellShortcuts);

  const signOutForm = useRef<HTMLFormElement>(null);
  const signOut = useMutation({
    mutationFn: async () => {
      // Calendar deletes waiting on Undo go now, while the session can send them.
      await sendPendingDeletes();
      forgetHiddenNotices();
      const instance = await queryClient.ensureQueryData(instanceQuery);
      if (instance.oidc.available) {
        // A browser form follows the provider's logout redirect as a navigation.
        // For a 204, the revoked session will be detected by the event stream.
        await clearNoteDrafts(user.id).catch(() => undefined);
        signOutForm.current?.requestSubmit();
        return false;
      }
      const { response } = await apiClient.POST('/api/v1/auth/logout', { redirect: 'manual' });
      if (!response.ok && response.status !== 401) {
        throw new Error('Could not sign out. Try again.');
      }
      await clearNoteDrafts(user.id).catch(() => undefined);
      return true;
    },
    onSuccess: (sessionEnded) => {
      if (sessionEnded) return endSession(queryClient, user.id);
    },
  });

  const entries: PaletteEntry[] = pillars.map(({ path, title, icon, action }) => ({
    id: path, label: title, icon, kind: 'navigation', run: () => onAction(action),
    binding: shortcutBinding(action, shortcuts),
  }));
  entries.push({
    id: 'settings', label: 'User Settings', icon: Settings, kind: 'navigation', binding: shortcutBinding('nav.settings', shortcuts),
    run: () => onAction('nav.settings'),
  });
  for (const section of settingsSections) {
    entries.push({
      id: 'settings-' + section.id, label: 'Settings: ' + section.label, icon: section.icon, kind: 'navigation',
      keywords: settingsSearchText(section), searchOnly: true, run: () => { void navigate({ to: section.to }); },
    });
  }
  for (const control of settingsControls) {
    const section = settingsSection(control.section)!;
    entries.push({
      id: 'settings-control-' + control.id, label: control.label, path: 'Settings · ' + section.label, icon: section.icon, kind: 'navigation',
      keywords: settingsSearchText(control), searchOnly: true, run: () => { void navigate({ to: section.to, hash: control.hash }); },
    });
  }
  if (user.is_admin) {
    entries.push({ id: 'admin', label: 'Admin', icon: Shield, kind: 'navigation', run: () => { void navigate({ to: '/admin' }); } });
  }
  if (capabilities?.features.drive && !today.isPending) {
    entries.push({ id: 'notes-today', label: 'Today', icon: CalendarDays, kind: 'command', run: () => today.mutate() });
  }
  if (currentPillar) {
    entries.push({
      id: 'sidebar', label: sidebarOpen ? 'Hide sidebar' : 'Show sidebar', icon: PanelLeft, kind: 'command', binding: shortcutBinding('shell.toggleSidebar', shortcuts),
      run: () => onAction('shell.toggleSidebar'),
    });
  }
  entries.push(
    { id: 'rail', label: 'Toggle navigation rail', icon: Pin, kind: 'command', binding: shortcutBinding('shell.toggleRail', shortcuts), run: () => toggleRail() },
    { id: 'shortcuts', label: 'Keyboard shortcuts', icon: Keyboard, kind: 'command', binding: shortcutBinding('shell.cheatSheet', shortcuts), run: () => setShortcutCardOpen(true) },
  );

  return (
    <StepUpProvider user={user}>
      <DriveUploads userID={user.id}>
        <div className="workspace" data-testid="workspace-shell">
          <a className="skip-link" href="#workspace-main">Skip to main content</a>
          <ShellShortcuts.Provider value={shortcuts}>
            <ShellShortcutActions.Provider value={onAction}>
              <WorkspaceHeader user={user} path={path} pillar={currentPillar} shortcuts={shortcuts}
                signingOut={signOut.isPending} signOut={() => signOut.mutate()} />
              <Rail shortcuts={shortcuts} />
              <form ref={signOutForm} method="post" action="/api/v1/auth/logout" hidden />
              <main id="workspace-main" className="workspace-main" tabIndex={-1}>
                {user.is_admin && <AdminNotices userID={user.id} />}
                <WorkspaceStorageNotice userID={user.id} />
                {user.is_admin && <AdminStorageNotice userID={user.id} />}
                <Outlet />
                {signOut.error && <p className="connection-notice" role="alert">{signOut.error.message}</p>}
                {today.error && <p className="connection-notice" role="alert">{today.error.message}</p>}
                <div role="status" className="connection-notice" data-testid="connection-status">
                  {status === 'reconnecting' && <><WifiOff size={15} aria-hidden="true" /> Reconnecting…</>}
                </div>
              </main>
            </ShellShortcutActions.Provider>
          </ShellShortcuts.Provider>
          <MailDockedComposerMount userID={user.id} />
          {capabilities?.features.mail && <MailLiveHost userID={user.id} />}
          {capabilities?.features.calendar && prefs && <CalendarReminderToasts userID={user.id}
            timezone={prefs.calendar_timezone || Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'}
            desktop={prefs.calendar_desktop_notifications} />}
          {overlay === 'palette' && <CommandPalette entries={entries} userID={user.id}
            canSearchDrive={!!capabilities?.features.drive} canSearchContacts={!!capabilities?.features.contacts}
            canSearchCalendar={!!capabilities?.features.calendar} canSearchMail={!!capabilities?.features.mail} calendarTimezone={prefs?.calendar_timezone}
            scope={currentPillar?.path === '/mail' ? 'mail' : undefined} close={() => setOverlay(null)} />}
          <ToastHost shortcuts={shortcuts} />
          {shortcutCardOpen && <ShortcutCard shortcuts={shortcuts} path={path} close={() => setShortcutCardOpen(false)} />}
        </div>
      </DriveUploads>
    </StepUpProvider>
  );
}
