import {
  createRootRouteWithContext, createRoute, createRouter, lazyRouteComponent, Link, Outlet, redirect, useRouter,
} from '@tanstack/react-router';
import { QueryClient, useQuery } from '@tanstack/react-query';
import { Compass, Shield } from 'lucide-react';
import { Suspense, useEffect } from 'react';
import { instanceQuery, profileQuery } from '../api/queries';
import { useAppearance } from '../appearance/use-appearance';
import { PillarFrame } from '../shell/pillar-frame';
import { pillars } from '../shell/pillars';
import { Settings } from '../shell/settings';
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

export function Standalone({ title, children }: { title: string; children?: React.ReactNode }) {
  useEffect(() => { document.title = title + ' | Outpost'; }, [title]);
  return (
    <main className="standalone" data-testid="standalone-shell">
      <section className="standalone-panel">
        <span className="brand-mark"><Compass size={22} aria-hidden="true" /></span>
        <h1>{title}</h1>
        {children}
      </section>
    </main>
  );
}

const workspace = createRoute({
  getParentRoute: () => root,
  id: 'workspace',
  beforeLoad: async ({ context, location }) => {
    const user = await context.queryClient.ensureQueryData(profileQuery);
    if (user) return { user };
    const instance = await context.queryClient.ensureQueryData(instanceQuery);
    const next = validateNext(location.href);
    throw redirect({ to: instance.initialized ? '/login' : '/setup', search: { next }, replace: true });
  },
  component: lazyRouteComponent(() => import("../shell/workspace"), "Workspace"),
});

const home = createRoute({
  getParentRoute: () => workspace,
  path: '/',
  beforeLoad: () => { throw redirect({ to: '/mail', replace: true }); },
});

const pillarRoutes = pillars.map((pillar) => createRoute({
  getParentRoute: () => workspace,
  path: pillar.path,
  component: () => <PillarFrame pillar={pillar} key={pillar.path} />,
}));

const settings = createRoute({
  getParentRoute: () => workspace,
  path: '/settings',
  component: () => {
    const { user } = settings.useRouteContext();
    return (
      <Suspense fallback={<header className="workspace-heading"><h1>User Settings</h1></header>}>
        <Settings userID={user.id} />
      </Suspense>
    );
  },
});

const admin = createRoute({
  getParentRoute: () => workspace,
  path: '/admin',
  beforeLoad: ({ context }) => {
    if (!context.user.is_admin) throw redirect({ to: '/mail', replace: true });
  },
  component: () => {
    const { data: user } = useQuery(profileQuery);
    return user?.is_admin ? (
      <>
        <header className="workspace-heading"><h1>Admin</h1></header>
        <section className="work-surface pillar-surface">
          <div className="empty-state">
            <span className="empty-icon"><Shield aria-hidden="true" size={25} /></span>
            <h2>Instance administration</h2>
            <p>User access and Instance settings will appear here.</p>
          </div>
        </section>
      </>
    ) : null;
  },
});

const validateAuthSearch = (search: Record<string, unknown>) => ({ next: validateNext(search.next) });

const login = createRoute({
  getParentRoute: () => root,
  path: '/login',
  validateSearch: validateAuthSearch,
  component: () => <Standalone title="Sign in to Outpost">
    <p>Browser sign-in will be available with the account screens.</p>
  </Standalone>,
});

const setup = createRoute({
  getParentRoute: () => root,
  path: '/setup',
  validateSearch: validateAuthSearch,
  component: () => <Standalone title="Set up Outpost">
    <p>Browser setup will be available with the account screens.</p>
  </Standalone>,
});

const routeTree = root.addChildren([
  workspace.addChildren([home, ...pillarRoutes, settings, admin]),
  login,
  setup,
]);

export const router = createRouter({ routeTree, context: { queryClient }, defaultPendingMs: 150 });

declare module '@tanstack/react-router' {
  interface Register {
    router: typeof router;
  }
}
