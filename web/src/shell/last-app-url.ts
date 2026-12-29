import type { CoreAppId, FrozenAppRouteSnapshot } from './app-activity-context';
import type { PillarPath } from './pillar-switcher';

export interface SavedAppRoute {
  readonly pathname: string;
  readonly search: Readonly<Record<string, unknown>>;
}

export type LastUrlByApp = Partial<Record<CoreAppId, SavedAppRoute>>;

export interface ResolvedAppNavigation {
  readonly to: string;
  readonly search: Record<string, unknown> | undefined;
  readonly resetScroll: boolean;
  readonly isActiveReset: boolean;
}

const ONE_SHOT_PARAMS_BY_APP: Readonly<Partial<Record<CoreAppId, ReadonlySet<string>>>> = {
  notes: new Set(['line']),
  mail: new Set(['message', 'folder', 'mail_view']),
  contacts: new Set(['reveal', 'books']),
};

export function coreAppForPillarPath(path: PillarPath): CoreAppId {
  return path.slice(1) as CoreAppId;
}

export function pillarPathForCoreApp(app: CoreAppId): PillarPath {
  return `/${app}` as PillarPath;
}

function sanitizeAppSearch(
  app: CoreAppId,
  raw: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const oneShot = ONE_SHOT_PARAMS_BY_APP[app];
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (value === undefined) continue;
    if (oneShot?.has(key)) continue;
    out[key] = value;
  }
  return out;
}

function searchRecordsEqual(
  a: Readonly<Record<string, unknown>>,
  b: Readonly<Record<string, unknown>>,
): boolean {
  const aKeys = Object.keys(a);
  const bKeys = Object.keys(b);
  if (aKeys.length !== bKeys.length) return false;
  for (const key of aKeys) {
    if (!Object.prototype.hasOwnProperty.call(b, key)) return false;
    const av = a[key];
    const bv = b[key];
    if (av === bv) continue;
    if (Array.isArray(av) && Array.isArray(bv)) {
      if (av.length !== bv.length) return false;
      for (let i = 0; i < av.length; i += 1) {
        if (av[i] !== bv[i]) return false;
      }
      continue;
    }
    return false;
  }
  return true;
}

export function recordLastAppUrl(
  prev: LastUrlByApp,
  snapshot: FrozenAppRouteSnapshot | null,
): LastUrlByApp {
  if (!snapshot) return prev;
  const search = sanitizeAppSearch(snapshot.app, snapshot.search);
  const existing = prev[snapshot.app];
  if (
    existing &&
    existing.pathname === snapshot.pathname &&
    searchRecordsEqual(existing.search, search)
  ) {
    return prev;
  }
  return {
    ...prev,
    [snapshot.app]: {
      pathname: snapshot.pathname,
      search,
    },
  };
}

export function normalizedAppRouteKey(snapshot: FrozenAppRouteSnapshot): string {
  const sanitized = sanitizeAppSearch(snapshot.app, snapshot.search);
  const keys = Object.keys(sanitized).sort();
  if (keys.length === 0) return snapshot.pathname;
  const ordered: Record<string, unknown> = {};
  for (const key of keys) {
    ordered[key] = sanitized[key];
  }
  return `${snapshot.pathname}${JSON.stringify(ordered)}`;
}

export function resolveAppNavigationTarget({
  targetApp,
  activeApp,
  lastUrlByApp,
  allowActiveReset,
}: {
  targetApp: CoreAppId;
  activeApp: CoreAppId | null;
  lastUrlByApp: LastUrlByApp;
  allowActiveReset: boolean;
}): ResolvedAppNavigation | null {
  const rootPath = pillarPathForCoreApp(targetApp);
  if (targetApp === activeApp) {
    if (!allowActiveReset) return null;
    return {
      to: rootPath,
      search: {},
      resetScroll: true,
      isActiveReset: true,
    };
  }

  const saved = lastUrlByApp[targetApp];
  if (saved) {
    return {
      to: saved.pathname,
      search: { ...saved.search },
      resetScroll: false,
      isActiveReset: false,
    };
  }

  return {
    to: rootPath,
    search: rootPath === '/drive' ? {} : undefined,
    resetScroll: true,
    isActiveReset: false,
  };
}

export function isAtAppRoot(snapshot: FrozenAppRouteSnapshot | null, app: CoreAppId): boolean {
  if (!snapshot || snapshot.app !== app) return false;
  if (snapshot.pathname !== pillarPathForCoreApp(app)) return false;
  return Object.keys(sanitizeAppSearch(app, snapshot.search)).length === 0;
}

export function scrollActiveAppToTop(): void {
  if (typeof window !== 'undefined') {
    window.scrollTo({ top: 0, behavior: 'instant' });
  }
  if (typeof document === 'undefined') return;
  const slot = document.querySelector<HTMLElement>(
    '.app-activity-slot[data-activity-state="visible"]',
  );
  if (!slot || typeof document.createTreeWalker !== 'function') return;
  const walker = document.createTreeWalker(slot, NodeFilter.SHOW_ELEMENT);
  let node = walker.nextNode();
  while (node) {
    if (
      node instanceof HTMLElement &&
      node.scrollTop > 0 &&
      !node.closest('.pillar-sidebar') &&
      !node.closest('.notes-editor-surface')
    ) {
      node.scrollTop = 0;
    }
    node = walker.nextNode();
  }
}
