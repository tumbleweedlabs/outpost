import {
  createRootRouteWithContext, createRoute, createRouter, lazyRouteComponent, Link, Outlet, redirect, useLocation, useRouter,
} from '@tanstack/react-router';
import { QueryClient, useQuery } from '@tanstack/react-query';
import { lazy, Suspense, useCallback, useEffect, useRef } from 'react';
import { Login, Register, Reset, Setup } from '../account/auth';
import { accountLinkToken } from '../account/auth-links';
import { Standalone } from '../account/standalone';
import { instanceQuery, profileQuery } from '../api/queries';
import { useAppearance } from '../appearance/use-appearance';
import { showToast } from '../components/ui/toast';
import { openMailtoCompose } from '../mail/compose/compose-sheet';
import { MailPage } from '../mail/mail-page';
import { extractRawMailtoParam, MAILTO_HANDLER_PATH, parseMailto } from '../mail/mailto';
import { validateMailSearch, type MailPhoneScreen } from '../mail/search';
import { DriveBrowser, type DriveRouteView } from '../drive/browser';
import type { DriveSearchParams, DriveSearchSort } from '../drive/search';
import { NotesPage } from '../notes/notes-page';
import { CalendarPage } from '../calendar/agenda';
import { validateCalendarSearch } from '../calendar/dates';
import {
  clearPendingWebcalSubscription,
  extractRawWebcalParam,
  parseWebcal,
  queueWebcalSubscription,
  WEBCAL_HANDLER_PATH,
} from '../calendar/webcal';
import { ContactsPage } from '../contacts/contacts-page';
import { validateContactSearch } from '../contacts/search';
import { validateNoteSearch } from '../notes/search';
import { pillars } from '../shell/pillars';
import { AdminAudit } from '../admin/audit';
import { AdminBackups } from '../admin/backups';
import { ConnectedAccounts } from '../admin/connected-accounts';
import { General, SignInSettings } from '../admin/general';
import { AdminJobs } from '../admin/jobs';
import { AdminLayout } from '../admin/layout';
import { AdminLogs } from '../admin/logs';
import { adminRedirects } from '../admin/sections';
import { OIDC } from '../admin/oidc';
import { AdminSMTP } from '../admin/smtp';
import { UserStorageSettings } from '../settings/storage';
import { AdminStorageUsage } from '../admin/storage-usage';
import { StorageSettings } from '../admin/storage';
import { AdminSystem } from '../admin/system';
import { Users } from '../admin/users';
import { ProfileAndAppearance, SettingsLayout } from '../settings/layout';
import { CalendarSettings } from '../settings/calendar';
import { MailSettings } from '../settings/mail';
import { MailAccountDetails } from '../settings/mail-account-details';
import { Security } from '../settings/security';
import { NotificationSettings } from '../settings/notifications';
import { NotesSettings } from '../settings/notes';
import { SecurityActivity } from '../settings/activity';
import { ShortcutSettings } from '../settings/shortcuts';
import { SyncConnectionDetails, SyncDAVSettings } from '../settings/sync-dav';
import { PublicSharePage, PublicShareUnavailable } from '../shares/public';
import { validateNext } from './next';

export const queryClient = new QueryClient({ defaultOptions: { queries: { retry: 1 } } });

const root = createRootRouteWithContext<{ queryClient: QueryClient }>()({
  component: Root,
  pendingComponent: () => <Standalone title="Opening Outpost…" />,
  errorComponent: RouteError,
  notFoundComponent: () => <Standalone title="Page not found"><Link to="/mail">Back to the workspace</Link></Standalone>,
});

function Root() {
  useAppearance();
  return <Outlet />;
}

function RouteError({ reset }: { reset: () => void }) {
  const router = useRouter();
  return (
    <Standalone title="Could not open this page">
      <button className="secondary-button" type="button" onClick={() => { reset(); void router.invalidate(); }}>Try again</button>
    </Standalone>
  );
}

async function requireUser({ context, location }: { context: { queryClient: QueryClient }; location: { href: string } }) {
  const user = await context.queryClient.ensureQueryData(profileQuery);
  if (user) return { user };
  const instance = await context.queryClient.ensureQueryData(instanceQuery);
  const next = validateNext(location.href);
  throw redirect({ to: instance.initialized ? '/login' : '/setup', search: { next }, replace: true });
}

const workspace = createRoute({
  getParentRoute: () => root,
  id: 'workspace',
  beforeLoad: requireUser,
  component: lazyRouteComponent(() => import("../shell/workspace"), "Workspace"),
});

const home = createRoute({
  getParentRoute: () => workspace,
  path: '/',
  beforeLoad: () => { throw redirect({ to: '/mail', replace: true }); },
});

const mail = createRoute({
  getParentRoute: () => workspace,
  path: '/mail',
  validateSearch: validateMailSearch,
  component: function MailRoute() {
    const navigate = mail.useNavigate();
    const router = useRouter();
    const { q, message, view } = mail.useSearch();
    const onMessageOpened = useCallback(() => {
      void navigate({ search: (current) => ({ ...current, message: undefined }), replace: true, resetScroll: false });
    }, [navigate]);
    const onPhoneScreen = useCallback((next: MailPhoneScreen | undefined, how: 'push' | 'replace' | 'back') => {
      if (how === 'back') router.history.back();
      else void navigate({ search: (current) => ({ ...current, view: next }), replace: how === 'replace', resetScroll: false });
    }, [navigate, router]);
    return <MailPage userID={mail.useRouteContext().user.id} query={q ?? ''} openMessageID={message}
      phoneScreen={view} onPhoneScreen={onPhoneScreen}
      onQueryChange={(query) => {
        void navigate({ search: (current) => ({ ...current, q: query || undefined }), replace: true, resetScroll: false });
      }}
      onMessageOpened={onMessageOpened} />;
  },
});

const mailCompose = createRoute({
  getParentRoute: () => workspace,
  path: MAILTO_HANDLER_PATH,
  validateSearch: (search: Record<string, unknown>): { mailto?: string } => ({
    mailto: typeof search.mailto === 'string' ? search.mailto : undefined,
  }),
  component: function MailComposeRoute() {
    const navigate = mailCompose.useNavigate();
    const { mailto } = mailCompose.useSearch();
    const searchStr = useLocation({ select: (location) => location.searchStr });
    const handledRef = useRef<string | symbol>(Symbol('unhandled'));

    useEffect(() => {
      let cancelled = false;
      const raw = extractRawMailtoParam(searchStr, mailto);
      const key = raw ?? '';
      const handle = async () => {
        await Promise.resolve();
        if (cancelled || handledRef.current === key) return;
        handledRef.current = key;
        if (raw !== undefined) {
          const parsed = parseMailto(raw);
          if (parsed) {
            const opened = await openMailtoCompose(parsed);
            if (!opened) {
              showToast({ message: 'Save or close the current draft before opening this email link.' });
            }
          } else if (raw.trim() !== '') {
            showToast({ message: 'That link is not a valid email link.' });
          }
        }
        if (!cancelled) {
          void navigate({ to: '/mail', replace: true });
        }
      };
      void handle();
      return () => { cancelled = true; };
    }, [mailto, navigate, searchStr]);

    return null;
  },
});

const calendar = createRoute({
  getParentRoute: () => workspace,
  path: '/calendar',
  validateSearch: validateCalendarSearch,
  component: () => {
    const navigate = calendar.useNavigate();
    return <CalendarPage pillar={pillars.find((pillar) => pillar.path === '/calendar')!}
      userID={calendar.useRouteContext().user.id} search={calendar.useSearch()}
      onNavigate={(search) => { void navigate({ search, resetScroll: false }); }} />;
  },
});

const calendarSubscribe = createRoute({
  getParentRoute: () => workspace,
  path: WEBCAL_HANDLER_PATH,
  validateSearch: (search: Record<string, unknown>): { url?: string } => ({
    url: typeof search.url === 'string' ? search.url : undefined,
  }),
  component: function CalendarSubscribeRoute() {
    const navigate = calendarSubscribe.useNavigate();
    const { url } = calendarSubscribe.useSearch();
    const searchStr = useLocation({ select: (location) => location.searchStr });
    const handledRef = useRef<string | symbol>(Symbol('unhandled'));

    useEffect(() => {
      let cancelled = false;
      const raw = extractRawWebcalParam(searchStr, url);
      const key = raw ?? '';
      const handle = async () => {
        await Promise.resolve();
        if (cancelled || handledRef.current === key) return;
        handledRef.current = key;
        if (raw !== undefined) {
          const parsed = parseWebcal(raw);
          if (parsed) {
            const queued = queueWebcalSubscription(parsed);
            if (!cancelled) {
              void navigate({ to: '/settings/calendar-contacts', replace: true }).catch(() => {
                clearPendingWebcalSubscription(queued.id);
              });
            }
            return;
          }
          if (raw.trim() !== '') {
            showToast({ message: 'That link is not a valid calendar link.' });
          }
        }
        if (!cancelled) {
          void navigate({ to: '/calendar', replace: true });
        }
      };
      void handle();
      return () => { cancelled = true; };
    }, [navigate, searchStr, url]);

    return null;
  },
});

const contacts = createRoute({
  getParentRoute: () => workspace,
  path: '/contacts',
  validateSearch: validateContactSearch,
  component: () => {
    const navigate = contacts.useNavigate();
    const { contact, q, books } = contacts.useSearch();
    return <ContactsPage userID={contacts.useRouteContext().user.id} contactID={contact ?? ''} query={q ?? ''}
      allBooks={books === 'all'}
      onAllBooksTaken={() => {
        void navigate({ search: (current) => ({ ...current, books: undefined }), replace: true, resetScroll: false });
      }}
      onSelectContact={(id) => {
        void navigate({ search: (current) => ({ ...current, contact: id || undefined }), replace: true, resetScroll: false });
      }}
      onQueryChange={(query) => {
        void navigate({ search: (current) => ({ ...current, q: query || undefined }), replace: true, resetScroll: false });
      }} />;
  },
});

const notes = createRoute({
  getParentRoute: () => workspace,
  path: '/notes',
  validateSearch: validateNoteSearch,
  component: () => <NotesPage userID={notes.useRouteContext().user.id} search={notes.useSearch()} />,
});

const notesIndex = createRoute({
  getParentRoute: () => notes,
  path: '/',
  component: () => null,
});

const noteDetail = createRoute({
  getParentRoute: () => notes,
  path: '/$noteId',
  validateSearch: (search: Record<string, unknown>): { line?: number } => {
    const { line } = search;
    return typeof line === 'number' && Number.isSafeInteger(line) && line > 0 ? { line } : {};
  },
  component: () => null,
});

type DriveRouteParams = DriveSearchParams & { folder?: string; view?: DriveRouteView; file?: string; preview?: string; select?: string };
const validDriveSearchSorts = new Set<DriveSearchSort>(['relevance', 'newest', 'oldest', 'name', 'size']);

const drive = createRoute({
  getParentRoute: () => workspace,
  path: '/drive',
  validateSearch: (search: Record<string, unknown>): DriveRouteParams => {
    const out: DriveRouteParams = {};
    if (typeof search.folder === 'string' && search.folder) {
      out.folder = search.folder;
    }
    if (typeof search.file === 'string' && search.file) {
      return { ...out, file: search.file };
    }
    if (search.hidden === true || search.hidden === 'true') out.hidden = true;
    if (typeof search.preview === 'string' && search.preview) {
      return { ...out, preview: search.preview };
    }
    if (!out.folder && (search.view === 'recent' || search.view === 'starred' || search.view === 'trash' || search.view === 'shared')) {
      out.view = search.view;
    }
    // A search result's path or Notes' Show in Drive opens the folder with that item selected.
    if (typeof search.select === 'string' && search.select && !out.view) out.select = search.select;
    if (typeof search.q === 'string' && search.q.trim()) out.q = search.q;
    if (typeof search.type === 'string' && search.type.trim()) out.type = search.type.trim();
    if (search.scope === 'trash' && out.view !== 'trash') out.scope = 'trash';
    if (search.scope === 'folder' && out.folder) out.scope = 'folder';
    if (typeof search.sort === 'string' && validDriveSearchSorts.has(search.sort as DriveSearchSort)) {
      out.sort = search.sort as DriveSearchSort;
    }
    return out;
  },
  component: () => {
    const { folder, view, file, preview, select, q, type, scope, hidden, sort } = drive.useSearch();
    return (
      <DriveBrowser
        userID={drive.useRouteContext().user.id}
        folder={folder}
        view={view}
        file={file}
        preview={preview}
        select={select}
        showHiddenPreview={preview ? hidden : undefined}
        search={{ q, type, scope, hidden: preview ? undefined : hidden, sort }}
      />
    );
  },
});

function LoadingSettings({ children }: { children: React.ReactNode }) {
  return <Suspense fallback={<p role="status">Loading settings…</p>}>{children}</Suspense>;
}

const settings = createRoute({
  getParentRoute: () => workspace,
  path: '/settings',
  component: SettingsLayout,
});

const appearance = createRoute({
  getParentRoute: () => settings,
  path: '/',
  component: () => <LoadingSettings><ProfileAndAppearance user={appearance.useRouteContext().user} /></LoadingSettings>,
});

const profileSettings = createRoute({
  getParentRoute: () => settings,
  path: '/profile',
  component: () => <LoadingSettings><ProfileAndAppearance user={profileSettings.useRouteContext().user} /></LoadingSettings>,
});

const storageSettings = createRoute({
  getParentRoute: () => settings,
  path: '/storage',
  component: () => <UserStorageSettings userID={storageSettings.useRouteContext().user.id} />,
});

const mailSettings = createRoute({
  getParentRoute: () => settings,
  path: '/mail',
  component: () => <MailSettings userID={mailSettings.useRouteContext().user.id} />,
});

const mailAccountSettings = createRoute({
  getParentRoute: () => settings,
  path: '/mail/$accountId',
  component: () => (
    <MailAccountDetails userID={mailAccountSettings.useRouteContext().user.id} accountID={mailAccountSettings.useParams().accountId} />
  ),
});

const notificationSettings = createRoute({
  getParentRoute: () => settings,
  path: '/notifications',
  component: () => <NotificationSettings userID={notificationSettings.useRouteContext().user.id} />,
});

const notesSettings = createRoute({
  getParentRoute: () => settings,
  path: '/notes',
  component: () => <NotesSettings userID={notesSettings.useRouteContext().user.id} />,
});

const calendarSettings = createRoute({
  getParentRoute: () => settings,
  path: '/calendar',
  component: () => <CalendarSettings userID={calendarSettings.useRouteContext().user.id} />,
});

// The old Sync & DAV address, which provider sign-in still returns to.
const syncDAVRedirect = createRoute({
  getParentRoute: () => settings,
  path: '/sync-dav',
  beforeLoad: ({ location }) => {
    throw redirect({ to: '/settings/calendar-contacts', search: location.search, hash: location.hash, replace: true });
  },
});

const syncDAV = createRoute({
  getParentRoute: () => settings,
  path: '/calendar-contacts',
  component: () => {
    const { user } = syncDAV.useRouteContext();
    return <SyncDAVSettings userID={user.id} admin={user.is_admin} />;
  },
});

const syncConnection = createRoute({
  getParentRoute: () => settings,
  path: '/calendar-contacts/$connectionId',
  component: () => (
    <SyncConnectionDetails userID={syncConnection.useRouteContext().user.id} connectionID={syncConnection.useParams().connectionId} />
  ),
});

const security = createRoute({
  getParentRoute: () => settings,
  path: '/security',
  component: () => <SecurityRoute />,
});

const securityActivity = createRoute({
  getParentRoute: () => settings,
  path: '/security/activity',
  component: () => <SecurityActivity userID={securityActivity.useRouteContext().user.id} />,
});

const shortcutSettings = createRoute({
  getParentRoute: () => settings,
  path: '/shortcuts',
  component: () => <LoadingSettings><ShortcutSettings userID={shortcutSettings.useRouteContext().user.id} /></LoadingSettings>,
});

function SecurityRoute() {
  const { data: user } = useQuery(profileQuery);
  return user ? <Security user={user} /> : null;
}

const admin = createRoute({
  getParentRoute: () => workspace,
  path: '/admin',
  beforeLoad: ({ context }) => {
    if (!context.user.is_admin) throw redirect({ to: '/mail', replace: true });
  },
  component: AdminLayout,
});

// The list route: Users & invites beside the section list on desktop.
const adminIndex = createRoute({
  getParentRoute: () => admin,
  path: '/',
  component: () => <Users userID={adminIndex.useRouteContext().user.id} />,
});

const adminUsers = createRoute({
  getParentRoute: () => admin,
  path: '/users',
  component: () => <Users userID={adminUsers.useRouteContext().user.id} />,
});

// A User's details open in a sheet over the list; a full page on phone.
const adminUser = createRoute({
  getParentRoute: () => admin,
  path: '/users/$userId',
  component: () => <Users userID={adminUser.useRouteContext().user.id} openUserID={adminUser.useParams().userId} />,
});

// Addresses from before Admin had grouped sections.
const adminRedirectRoutes = Object.entries(adminRedirects).map(([from, to]) => createRoute({
  getParentRoute: () => admin,
  path: from.slice('/admin'.length),
  beforeLoad: ({ location }) => {
    throw redirect({ to, search: location.search, hash: location.hash, replace: true });
  },
}));

const adminGeneral = createRoute({
  getParentRoute: () => admin,
  path: '/general',
  component: () => <LoadingSettings><General userID={adminGeneral.useRouteContext().user.id} /></LoadingSettings>,
});

const adminStorage = createRoute({
  getParentRoute: () => admin,
  path: '/storage',
  component: () => {
    const { user } = adminStorage.useRouteContext();
    return (
      <>
        <AdminStorageUsage userID={user.id} />
        <LoadingSettings><StorageSettings userID={user.id} /></LoadingSettings>
      </>
    );
  },
});

const adminSignIn = createRoute({
  getParentRoute: () => admin,
  path: '/sign-in',
  component: () => {
    const { user } = adminSignIn.useRouteContext();
    return (
      <LoadingSettings>
        <SignInSettings userID={user.id} />
        <OIDC userID={user.id} />
      </LoadingSettings>
    );
  },
});

const adminConnectedAccounts = createRoute({
  getParentRoute: () => admin,
  path: '/connected-accounts',
  component: () => <LoadingSettings><ConnectedAccounts userID={adminConnectedAccounts.useRouteContext().user.id} /></LoadingSettings>,
});

const adminSystem = createRoute({
  getParentRoute: () => admin,
  path: '/system',
  component: () => <AdminSystem userID={adminSystem.useRouteContext().user.id} />,
});

const adminJobs = createRoute({
  getParentRoute: () => admin,
  path: '/jobs',
  component: () => <AdminJobs userID={adminJobs.useRouteContext().user.id} />,
});

const adminLogs = createRoute({
  getParentRoute: () => admin,
  path: '/logs',
  component: () => <AdminLogs />,
});

const adminAudit = createRoute({
  getParentRoute: () => admin,
  path: '/audit',
  component: () => <AdminAudit userID={adminAudit.useRouteContext().user.id} />,
});

const adminBackups = createRoute({
  getParentRoute: () => admin,
  path: '/backups',
  component: () => <AdminBackups userID={adminBackups.useRouteContext().user.id} />,
});

const adminEmail = createRoute({
  getParentRoute: () => admin,
  path: '/email',
  component: () => {
    const { user } = adminEmail.useRouteContext();
    return <AdminSMTP userID={user.id} adminEmail={user.email} />;
  },
});

const validateAuthSearch = (search: Record<string, unknown>) => ({ next: validateNext(search.next) });

const login = createRoute({
  getParentRoute: () => root,
  path: '/login',
  validateSearch: validateAuthSearch,
  beforeLoad: async ({ context, search }) => {
    const instance = await context.queryClient.fetchQuery(instanceQuery);
    if (!instance.initialized) throw redirect({ to: '/setup', search, replace: true });
  },
  component: () => <Login next={login.useSearch().next} />,
});

const setup = createRoute({
  getParentRoute: () => root,
  path: '/setup',
  validateSearch: validateAuthSearch,
  beforeLoad: async ({ context, search }) => {
    const instance = await context.queryClient.fetchQuery({ ...instanceQuery, staleTime: 0 });
    if (instance.initialized) {
      throw redirect({ to: '/login', search, replace: true });
    }
  },
  component: () => <Setup next={setup.useSearch().next} />,
});

const ComposeWindow = lazy(() => import('../mail/compose/compose-window').then((module) => ({ default: module.ComposeWindow })));

// A draft popped out of the docked composer: just the form, in its own window.
const composeWindow = createRoute({
  getParentRoute: () => root,
  path: '/compose/$draftId',
  beforeLoad: requireUser,
  component: () => (
    <Suspense fallback={<Standalone title="Opening draft…" />}>
      <ComposeWindow userID={composeWindow.useRouteContext().user.id} draftID={composeWindow.useParams().draftId} />
    </Suspense>
  ),
});

const registration = createRoute({
  getParentRoute: () => root,
  path: '/register',
  validateSearch: validateAuthSearch,
  component: () => <Register next={registration.useSearch().next} />,
});

const invite = createRoute({
  getParentRoute: () => root,
  path: '/invite',
  component: () => {
    const token = accountLinkToken(useLocation({ select: (location) => location.hash }));
    return <Register key={token} next="/" invite token={token} />;
  },
});

const resetRoutes = (['password', 'totp'] as const).map((kind) => createRoute({
  getParentRoute: () => root,
  path: kind === 'password' ? '/reset/password' : '/reset/totp',
  component: () => {
    const token = accountLinkToken(useLocation({ select: (location) => location.hash }));
    return <Reset key={kind + token} kind={kind} token={token} />;
  },
}));

const publicShareIndex = createRoute({
  getParentRoute: () => root,
  path: '/s',
  component: PublicShareUnavailable,
});

const publicShare = createRoute({
  getParentRoute: () => root,
  path: '/s/$token',
  component: () => {
    const { token } = publicShare.useParams();
    return <PublicSharePage token={token} />;
  },
});

const publicShareCatchAll = createRoute({
  getParentRoute: () => root,
  path: '/s/$',
  component: PublicShareUnavailable,
});

// The shared interface pieces, one example each (not linked from the app).
const uiKit = createRoute({
  getParentRoute: () => workspace,
  path: '/ui-kit',
  component: lazyRouteComponent(() => import('../components/ui/kit'), 'UIKit'),
});

const uiKitSection = createRoute({
  getParentRoute: () => uiKit,
  path: '$section',
});

const routeTree = root.addChildren([
  workspace.addChildren([
    home, mail, mailCompose, drive, calendar, calendarSubscribe, contacts, notes.addChildren([notesIndex, noteDetail]),
    settings.addChildren([appearance, profileSettings, storageSettings, mailSettings, mailAccountSettings, calendarSettings, notesSettings, notificationSettings, syncDAVRedirect, syncDAV, syncConnection, security, securityActivity, shortcutSettings]),
    uiKit.addChildren([uiKitSection]),
    admin.addChildren([adminIndex, adminUsers, adminUser, ...adminRedirectRoutes, adminSystem, adminJobs, adminLogs, adminAudit, adminBackups, adminGeneral, adminSignIn, adminConnectedAccounts, adminStorage, adminEmail]),
  ]),
  composeWindow, login, setup, registration, invite, ...resetRoutes, publicShareIndex, publicShare, publicShareCatchAll,
]);

export const router = createRouter({ routeTree, context: { queryClient }, defaultPendingMs: 150 });

declare module '@tanstack/react-router' {
  interface Register {
    router: typeof router;
  }
}
