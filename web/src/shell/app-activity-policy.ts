import { CORE_APP_IDS, type CoreAppId, type FrozenAppRouteSnapshot } from './app-activity-context';

export const DESKTOP_ACTIVITY_SLOT_LIMIT = 6;
export const CONSTRAINED_ACTIVITY_SLOT_LIMIT = 3;
export const LOW_MEMORY_GB_THRESHOLD = 4;

export interface DeviceMemoryNavigator {
  deviceMemory?: number;
}

export interface NetworkInformationLike {
  saveData?: boolean;
  effectiveType?: string;
}

export interface ConnectionNavigator {
  connection?: NetworkInformationLike;
}

export interface IdleWindowLike {
  requestAnimationFrame?: (cb: FrameRequestCallback) => number;
  cancelAnimationFrame?: (id: number) => void;
  requestIdleCallback?: (cb: IdleRequestCallback, options?: IdleRequestOptions) => number;
  cancelIdleCallback?: (id: number) => void;
  setTimeout: typeof setTimeout;
  clearTimeout: typeof clearTimeout;
}

export interface RouterMatchLike {
  fullPath?: string;
  routeId?: string;
  pathname?: string;
  params?: object;
  search?: object;
}

export interface RouterLocationLike {
  pathname: string;
  searchStr: string;
  search?: object;
  state?: {
    __TSR_key?: string;
    key?: string;
  };
}

const APP_FULL_PATHS: Readonly<Record<string, CoreAppId>> = {
  '/mail': 'mail',
  '/calendar': 'calendar',
  '/contacts': 'contacts',
  '/tasks': 'tasks',
  '/notes': 'notes',
  '/drive': 'drive',
};

export function isLowMemoryDevice(
  nav: DeviceMemoryNavigator | undefined = typeof navigator !== 'undefined'
    ? (navigator as Navigator & DeviceMemoryNavigator)
    : undefined,
): boolean {
  const mem = nav?.deviceMemory;
  return (
    typeof mem === 'number' && Number.isFinite(mem) && mem > 0 && mem <= LOW_MEMORY_GB_THRESHOLD
  );
}

export function resolveActivitySlotLimit(isPhone: boolean, nav?: DeviceMemoryNavigator): number {
  if (isPhone || isLowMemoryDevice(nav)) return CONSTRAINED_ACTIVITY_SLOT_LIMIT;
  return DESKTOP_ACTIVITY_SLOT_LIMIT;
}

/**
 * Updates the MRU list of mounted core Apps (index 0 = most recently used),
 * inserting or promoting `activeApp` when non-null and evicting the oldest
 * hidden Apps whenever the count exceeds `limit`.
 */
export function touchMountedApps(
  current: readonly CoreAppId[],
  activeApp: CoreAppId | null,
  limit: number,
): CoreAppId[] {
  const cap = Math.max(1, limit);
  const next = [...current];
  if (activeApp !== null) {
    const idx = next.indexOf(activeApp);
    if (idx > 0) {
      next.splice(idx, 1);
      next.unshift(activeApp);
    } else if (idx === -1) {
      next.unshift(activeApp);
    }
  }
  if (next.length > cap) {
    return next.slice(0, cap);
  }
  return next;
}

export function shouldIdlePreloadAppChunks(
  nav: ConnectionNavigator | undefined = typeof navigator !== 'undefined'
    ? (navigator as Navigator & ConnectionNavigator)
    : undefined,
): boolean {
  const conn = nav?.connection;
  if (!conn) return true;
  if (conn.saveData === true) return false;
  if (conn.effectiveType === '2g' || conn.effectiveType === 'slow-2g') return false;
  return true;
}

export function otherCoreApps(activeApp: CoreAppId): CoreAppId[] {
  return CORE_APP_IDS.filter((app) => app !== activeApp);
}

/**
 * Idle-preloads the other 5 App JS chunks sequentially after first paint using
 * `requestIdleCallback`, skipping preload on `saveData` or `2g` / `slow-2g`.
 * Returns a cancel function for cleanup.
 */
export function scheduleIdleAppPreload({
  activeApp,
  preload,
  shouldPreload = shouldIdlePreloadAppChunks,
  win = typeof window !== 'undefined' ? (window as unknown as IdleWindowLike) : undefined,
}: {
  activeApp: CoreAppId;
  preload: (app: CoreAppId) => Promise<void> | void;
  shouldPreload?: () => boolean;
  win?: IdleWindowLike;
}): () => void {
  if (!win || !shouldPreload()) return () => {};

  const queue = otherCoreApps(activeApp);
  let cancelled = false;
  let rafId: number | null = null;
  let idleId: number | null = null;
  let timeoutId: ReturnType<typeof setTimeout> | null = null;

  const scheduleNext = () => {
    if (cancelled || queue.length === 0 || !shouldPreload()) return;

    const runStep = () => {
      idleId = null;
      timeoutId = null;
      if (cancelled || !shouldPreload()) return;
      const nextApp = queue.shift();
      if (!nextApp) return;
      Promise.resolve()
        .then(() => preload(nextApp))
        .catch(() => undefined)
        .finally(() => {
          if (!cancelled && queue.length > 0) {
            scheduleNext();
          }
        });
    };

    if (typeof win.requestIdleCallback === 'function') {
      idleId = win.requestIdleCallback(runStep, { timeout: 2000 });
    } else {
      timeoutId = win.setTimeout(runStep, 1);
    }
  };

  if (typeof win.requestAnimationFrame === 'function') {
    rafId = win.requestAnimationFrame(() => {
      rafId = null;
      scheduleNext();
    });
  } else {
    scheduleNext();
  }

  return () => {
    cancelled = true;
    if (rafId !== null && typeof win.cancelAnimationFrame === 'function') {
      win.cancelAnimationFrame(rafId);
      rafId = null;
    }
    if (idleId !== null && typeof win.cancelIdleCallback === 'function') {
      win.cancelIdleCallback(idleId);
      idleId = null;
    }
    if (timeoutId !== null) {
      win.clearTimeout(timeoutId);
      timeoutId = null;
    }
  };
}

function normalizeParams(raw: object | undefined): Readonly<Record<string, string | undefined>> {
  if (!raw) return {};
  const out: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value === 'string') out[key] = value;
  }
  return out;
}

function serializeSearchKey(search: Readonly<Record<string, unknown>>): string {
  const keys = Object.keys(search)
    .filter((key) => search[key] !== undefined)
    .sort();
  if (keys.length === 0) return '';
  const ordered: Record<string, unknown> = {};
  for (const key of keys) {
    ordered[key] = search[key];
  }
  return JSON.stringify(ordered);
}

function locationMatchesLeaf(
  loc: RouterLocationLike | undefined,
  leafMatch: RouterMatchLike,
): boolean {
  if (!loc) return false;
  if (leafMatch.pathname !== undefined && loc.pathname !== leafMatch.pathname) {
    return false;
  }
  if (loc.search !== undefined && leafMatch.search !== undefined) {
    return shallowRecordEqual(
      loc.search as Readonly<Record<string, unknown>>,
      leafMatch.search as Readonly<Record<string, unknown>>,
    );
  }
  return true;
}

/**
 * Resolves the active core App and its validated route snapshot from TanStack
 * Router matches. Non-App routes (`/settings/*`, `/admin/*`, `/mail/compose`,
 * `/calendar/subscribe`, `/ui-kit`, redirects) return `null` so they remain on `<Outlet />`.
 *
 * Because TanStack Router updates `location` before `matches` (Pending) and
 * `matches` before `resolvedLocation` (Rendering), this matches `leafMatch`
 * against `location` vs `resolvedLocation` so `pathname`, `searchStr`, and
 * `historyKey` always belong to the exact same committed navigation as `matches`.
 */
export function matchCoreAppFromMatches(
  matches: readonly RouterMatchLike[],
  location: RouterLocationLike,
  resolvedLocation?: RouterLocationLike,
): FrozenAppRouteSnapshot | null {
  let app: CoreAppId | null = null;
  let appMatch: RouterMatchLike | null = null;

  for (const match of matches) {
    const fullPath = match.fullPath;
    if (fullPath && fullPath in APP_FULL_PATHS) {
      app = APP_FULL_PATHS[fullPath]!;
      appMatch = match;
      break;
    }
  }

  if (!app || !appMatch) return null;

  const leafMatch = matches[matches.length - 1] ?? appMatch;
  const matchedLocation = locationMatchesLeaf(location, leafMatch)
    ? location
    : locationMatchesLeaf(resolvedLocation, leafMatch)
      ? resolvedLocation!
      : location;

  const pathname = leafMatch.pathname ?? matchedLocation.pathname;
  const search = (leafMatch.search ?? {}) as Readonly<Record<string, unknown>>;
  const appSearch = (appMatch.search ?? {}) as Readonly<Record<string, unknown>>;
  const searchStr = serializeSearchKey(search);
  const historyKey = matchedLocation.state?.__TSR_key ?? matchedLocation.state?.key ?? 'default';

  return {
    app,
    active: true,
    pathname,
    searchStr,
    params: normalizeParams(leafMatch.params),
    search,
    appSearch,
    historyKey,
  };
}

export function snapshotsEqual(
  a: FrozenAppRouteSnapshot | undefined,
  b: FrozenAppRouteSnapshot,
): boolean {
  if (!a) return false;
  if (
    a.app !== b.app ||
    a.active !== b.active ||
    a.pathname !== b.pathname ||
    a.searchStr !== b.searchStr ||
    a.historyKey !== b.historyKey
  ) {
    return false;
  }
  return (
    shallowRecordEqual(a.params, b.params) &&
    shallowRecordEqual(a.search, b.search) &&
    shallowRecordEqual(a.appSearch, b.appSearch)
  );
}

function shallowRecordEqual(
  a: Readonly<Record<string, unknown>>,
  b: Readonly<Record<string, unknown>>,
): boolean {
  if (a === b) return true;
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
