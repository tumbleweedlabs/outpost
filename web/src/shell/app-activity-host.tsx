import { useNavigate, useRouter, useRouterState } from '@tanstack/react-router';
import {
  Activity,
  Component,
  memo,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ErrorInfo,
  type ReactNode,
  type RefObject,
} from 'react';
import type { CalendarSearch } from '../calendar/dates';
import type { validateContactSearch } from '../contacts/search-query';
import type { validateDriveSearch } from '../drive/search-query';
import { useIsPhone } from '../lib/phone';
import type { MailPhoneScreen, validateMailSearch } from '../mail/search-query';
import type { NoteSearchParams } from '../notes/search';
import { isChunkLoadError } from '../routing/chunk-reload';
import type { TasksSearch } from '../tasks/search-params';

type MailSearch = ReturnType<typeof validateMailSearch>;
type ContactSearch = ReturnType<typeof validateContactSearch>;
type DriveSearch = ReturnType<typeof validateDriveSearch>;
import {
  AppActivityContext,
  AppActivitySlotLifecycleContext,
  CORE_APP_IDS,
  type CoreAppId,
  type FrozenAppRouteSnapshot,
  type PreservedSlotResource,
  type RegisterSlotResource,
} from './app-activity-context';
import {
  LazyCalendarApp,
  LazyContactsApp,
  LazyDriveApp,
  LazyMailApp,
  LazyNotesApp,
  LazyTasksApp,
  preloadAppChunk,
} from './app-activity-loaders';
import {
  matchCoreAppFromMatches,
  resolveActivitySlotLimit,
  scheduleIdleAppPreload,
  snapshotsEqual,
  touchMountedApps,
} from './app-activity-policy';
import { normalizedAppRouteKey } from './last-app-url';
import { pillars } from './pillars';

const calendarPillar = pillars.find((pillar) => pillar.path === '/calendar')!;

function WorkspacePending() {
  return (
    <div className="work-surface pillar-surface" role="status" data-testid="workspace-pending">
      <p className="muted">Loading…</p>
    </div>
  );
}

interface ScrollOffset {
  top: number;
  left: number;
}

interface SlotScrollStore {
  active: boolean;
  hasBeenHidden: boolean;
  hiddenRouteKey: string | null;
  windowScroll: ScrollOffset;
  elements: Map<HTMLElement, ScrollOffset>;
}

function createSlotScrollStore(): SlotScrollStore {
  return {
    active: true,
    hasBeenHidden: false,
    hiddenRouteKey: null,
    windowScroll: { top: 0, left: 0 },
    elements: new Map(),
  };
}

function captureSlotScrollSnapshot(
  slot: HTMLElement | null,
  store: SlotScrollStore,
  routeKey: string,
): void {
  if (typeof window !== 'undefined') {
    store.windowScroll = { top: window.scrollY, left: window.scrollX };
  }
  store.hiddenRouteKey = routeKey;
  store.hasBeenHidden = true;

  if (!slot) return;

  for (const [el] of store.elements) {
    if (!el.isConnected) {
      store.elements.delete(el);
      continue;
    }
    if (el.clientHeight > 0 || el.clientWidth > 0) {
      store.elements.set(el, { top: el.scrollTop, left: el.scrollLeft });
    }
  }

  if (typeof document === 'undefined' || typeof document.createTreeWalker !== 'function') return;
  const walker = document.createTreeWalker(slot, NodeFilter.SHOW_ELEMENT);
  let node = walker.nextNode();
  while (node) {
    if (node instanceof HTMLElement && (node.scrollTop !== 0 || node.scrollLeft !== 0)) {
      store.elements.set(node, { top: node.scrollTop, left: node.scrollLeft });
    }
    node = walker.nextNode();
  }
}

function applySlotScrollRestore(store: SlotScrollStore, sameRoute: boolean): boolean {
  let needsFollowUp = false;
  for (const [el, pos] of store.elements) {
    if (!el.isConnected) {
      store.elements.delete(el);
      continue;
    }
    if (!sameRoute && !el.closest('.pillar-sidebar')) {
      store.elements.delete(el);
      continue;
    }
    if (pos.top !== 0 || pos.left !== 0) {
      if (el.scrollTop !== pos.top) el.scrollTop = pos.top;
      if (el.scrollLeft !== pos.left) el.scrollLeft = pos.left;
      if (Math.abs(el.scrollTop - pos.top) > 1 || Math.abs(el.scrollLeft - pos.left) > 1) {
        needsFollowUp = true;
      }
    }
  }
  if (
    sameRoute &&
    typeof window !== 'undefined' &&
    (store.windowScroll.top !== 0 || store.windowScroll.left !== 0)
  ) {
    if (
      Math.abs(window.scrollY - store.windowScroll.top) > 1 ||
      Math.abs(window.scrollX - store.windowScroll.left) > 1
    ) {
      window.scrollTo({
        top: store.windowScroll.top,
        left: store.windowScroll.left,
        behavior: 'instant',
      });
      if (
        Math.abs(window.scrollY - store.windowScroll.top) > 1 ||
        Math.abs(window.scrollX - store.windowScroll.left) > 1
      ) {
        needsFollowUp = true;
      }
    }
  }
  return needsFollowUp;
}

function closeHiddenNativeOverlays(slot: HTMLElement | null): void {
  if (!slot) return;
  for (const dialog of slot.querySelectorAll<HTMLDialogElement>('dialog[open]')) {
    try {
      dialog.close();
    } catch {
      // Ignore already-closed or detached dialogs.
    }
  }
  try {
    for (const popover of slot.querySelectorAll<HTMLElement>('[popover]:popover-open')) {
      try {
        popover.hidePopover();
      } catch {
        // Ignore already-hidden popovers.
      }
    }
  } catch {
    // Ignore when :popover-open is unsupported in test environments.
  }
}

class AppSlotErrorBoundary extends Component<
  { app: CoreAppId; children: ReactNode },
  { error: unknown }
> {
  state: { error: unknown } = { error: null };

  static getDerivedStateFromError(error: unknown): { error: unknown } {
    return { error };
  }

  componentDidCatch(_error: Error, _info: ErrorInfo): void {
    // Contained within this App slot so sibling kept-alive Apps stay intact.
  }

  render(): ReactNode {
    if (this.state.error) {
      if (isChunkLoadError(this.state.error)) {
        throw this.state.error;
      }
      return (
        <div
          className="work-surface pillar-surface"
          role="alert"
          data-testid={`app-slot-error-${this.props.app}`}
        >
          <div className="empty-state">
            <h2>Something went wrong</h2>
            <p>This app ran into an unexpected error. Your other open apps are unaffected.</p>
            <button
              type="button"
              className="secondary-button"
              onClick={() => this.setState({ error: null })}
            >
              Try again
            </button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

/**
 * Captures live scroll offsets inside `commitBeforeMutationEffects` strictly
 * before `<Activity mode="hidden">` applies `display: none !important` and
 * Chromium tears down scrollable layout boxes.
 */
class PreHideScrollCapture extends Component<{
  active: boolean;
  routeKey: string;
  slotRef: RefObject<HTMLDivElement | null>;
  store: SlotScrollStore;
  children: ReactNode;
}> {
  getSnapshotBeforeUpdate(prevProps: Readonly<{ active: boolean; routeKey: string }>): null {
    if (prevProps.active && !this.props.active) {
      captureSlotScrollSnapshot(this.props.slotRef.current, this.props.store, prevProps.routeKey);
    }
    return null;
  }

  componentDidUpdate(): void {
    // Required by React when getSnapshotBeforeUpdate is defined.
  }

  render(): ReactNode {
    return this.props.children;
  }
}

/**
 * Mounted as the FIRST child inside `<Activity>` so its `useLayoutEffect` runs
 * before any App child `useLayoutEffect` on `hidden -> visible` reveal,
 * restoring inner container and window scroll offsets before child measurement
 * observers (such as virtualized lists) read `scrollTop`.
 */
function ActivityScrollRestorer({
  slotRef,
  store,
  routeKey,
}: {
  slotRef: RefObject<HTMLDivElement | null>;
  store: SlotScrollStore;
  routeKey: string;
}) {
  const router = useRouter();
  const routeKeyRef = useRef(routeKey);
  routeKeyRef.current = routeKey;

  useLayoutEffect(() => {
    const slot = slotRef.current;
    let cancelled = false;
    let rafId: number | null = null;
    let userScrolled = false;
    let unsubRendered: (() => void) | null = null;
    let ignoreWindowScroll = false;

    const markUserScrolled = () => {
      userScrolled = true;
      ignoreWindowScroll = false;
      if (unsubRendered) {
        unsubRendered();
        unsubRendered = null;
      }
    };

    if (store.hasBeenHidden) {
      const sameRoute = store.hiddenRouteKey === routeKeyRef.current;
      const needsFollowUp = applySlotScrollRestore(store, sameRoute);
      // TanStack Router's built-in `onRendered` listener calls `window.scrollTo(0, 0)`
      // on default navigations (such as Navigation Rail clicks) after `useLayoutEffect`.
      // Registering a one-shot `onRendered` listener here runs strictly after it in the
      // same synchronous emit pass so the saved scroll position sticks with zero flicker.
      if (sameRoute && typeof router.subscribe === 'function') {
        ignoreWindowScroll = true;
        unsubRendered = router.subscribe('onRendered', () => {
          if (unsubRendered) {
            unsubRendered();
            unsubRendered = null;
          }
          if (!cancelled && store.active && !userScrolled) {
            applySlotScrollRestore(store, true);
          }
          if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
            window.requestAnimationFrame(() => {
              ignoreWindowScroll = false;
            });
          } else {
            ignoreWindowScroll = false;
          }
        });
      }
      if (
        (needsFollowUp || sameRoute) &&
        typeof window !== 'undefined' &&
        typeof window.requestAnimationFrame === 'function'
      ) {
        rafId = window.requestAnimationFrame(() => {
          rafId = null;
          if (!cancelled && store.active && !userScrolled) {
            applySlotScrollRestore(store, sameRoute);
          }
          if (!unsubRendered) {
            ignoreWindowScroll = false;
          }
        });
      }
    }

    const onInnerScroll = (event: Event) => {
      if (!store.active) return;
      const target = event.target;
      if (!(target instanceof HTMLElement)) return;
      if (target.clientHeight === 0 && target.clientWidth === 0) return;
      store.elements.set(target, { top: target.scrollTop, left: target.scrollLeft });
    };

    const onWindowScroll = () => {
      if (!store.active || ignoreWindowScroll || typeof window === 'undefined') return;
      store.windowScroll = { top: window.scrollY, left: window.scrollX };
    };

    slot?.addEventListener('scroll', onInnerScroll, { capture: true, passive: true });
    slot?.addEventListener('wheel', markUserScrolled, { capture: true, passive: true });
    slot?.addEventListener('touchstart', markUserScrolled, { capture: true, passive: true });
    slot?.addEventListener('pointerdown', markUserScrolled, { capture: true, passive: true });
    if (typeof window !== 'undefined') {
      window.addEventListener('scroll', onWindowScroll, { passive: true });
    }

    return () => {
      cancelled = true;
      if (unsubRendered) {
        unsubRendered();
        unsubRendered = null;
      }
      if (
        rafId !== null &&
        typeof window !== 'undefined' &&
        typeof window.cancelAnimationFrame === 'function'
      ) {
        window.cancelAnimationFrame(rafId);
      }
      slot?.removeEventListener('scroll', onInnerScroll, { capture: true });
      slot?.removeEventListener('wheel', markUserScrolled, { capture: true });
      slot?.removeEventListener('touchstart', markUserScrolled, { capture: true });
      slot?.removeEventListener('pointerdown', markUserScrolled, { capture: true });
      if (typeof window !== 'undefined') {
        window.removeEventListener('scroll', onWindowScroll);
      }
    };
  }, [router, slotRef, store]);

  // Safety net: close any remaining native modal `<dialog open>` or native
  // `[popover]:popover-open` inside this slot when `<Activity>` hides it so
  // hidden top-layer elements can never leave the rest of the page inert.
  useEffect(() => {
    const slot = slotRef.current;
    return () => {
      closeHiddenNativeOverlays(slot);
    };
  }, [slotRef]);

  return null;
}

const MailSlot = memo(function MailSlot({
  userID,
  snapshot,
}: {
  userID: string;
  snapshot: FrozenAppRouteSnapshot;
}) {
  const navigate = useNavigate({ from: '/mail' });
  const router = useRouter();
  const { q, message, folder, mail_view, view, sort } = snapshot.appSearch as MailSearch;

  const onMessageOpened = useCallback(() => {
    void navigate({
      search: (current) => ({ ...current, message: undefined }),
      replace: true,
      resetScroll: false,
    });
  }, [navigate]);
  const onFolderOpened = useCallback(() => {
    void navigate({
      search: (current) => ({ ...current, folder: undefined }),
      replace: true,
      resetScroll: false,
    });
  }, [navigate]);
  const onMailViewOpened = useCallback(() => {
    void navigate({
      search: (current) => ({ ...current, mail_view: undefined }),
      replace: true,
      resetScroll: false,
    });
  }, [navigate]);
  const onPhoneScreen = useCallback(
    (next: MailPhoneScreen | undefined, how: 'push' | 'replace' | 'back') => {
      if (how === 'back') router.history.back();
      else
        void navigate({
          search: (current) => ({ ...current, view: next }),
          replace: how === 'replace',
          resetScroll: false,
        });
    },
    [navigate, router],
  );
  const onQueryChange = useCallback(
    (query: string) => {
      void navigate({
        search: (current) => ({ ...current, q: query || undefined }),
        replace: true,
        resetScroll: false,
      });
    },
    [navigate],
  );

  return (
    <LazyMailApp
      userID={userID}
      historyKey={snapshot.historyKey}
      query={q ?? ''}
      openMessageID={message}
      openFolderID={folder}
      onFolderOpened={onFolderOpened}
      openMailViewID={mail_view}
      onMailViewOpened={onMailViewOpened}
      phoneScreen={view}
      sort={sort}
      onPhoneScreen={onPhoneScreen}
      onQueryChange={onQueryChange}
      onMessageOpened={onMessageOpened}
    />
  );
});

const CalendarSlot = memo(function CalendarSlot({
  userID,
  snapshot,
}: {
  userID: string;
  snapshot: FrozenAppRouteSnapshot;
}) {
  const navigate = useNavigate();
  const onNavigate = useCallback(
    (nextSearch: CalendarSearch) => {
      void navigate({ to: '/calendar', search: nextSearch, resetScroll: false });
    },
    [navigate],
  );

  return (
    <LazyCalendarApp
      pillar={calendarPillar}
      userID={userID}
      search={snapshot.appSearch as CalendarSearch}
      onNavigate={onNavigate}
    />
  );
});

const ContactsSlot = memo(function ContactsSlot({
  userID,
  snapshot,
}: {
  userID: string;
  snapshot: FrozenAppRouteSnapshot;
}) {
  const navigate = useNavigate({ from: '/contacts' });
  const { contact, book, q, books, reveal, view } = snapshot.appSearch as ContactSearch;

  const onRevealTaken = useCallback(() => {
    void navigate({
      search: (current) => ({ ...current, reveal: undefined }),
      replace: true,
      resetScroll: false,
    });
  }, [navigate]);
  const onTrashViewChange = useCallback(
    (inTrash: boolean, selectedID?: string, selectedBookID?: string) => {
      void navigate({
        search: (current) => ({
          ...current,
          view: inTrash ? 'trash' : undefined,
          contact: inTrash && !selectedBookID ? selectedID || undefined : undefined,
          book: inTrash ? selectedBookID || undefined : undefined,
          q: inTrash ? undefined : current.q,
          reveal: undefined,
        }),
        replace: true,
        resetScroll: false,
      });
    },
    [navigate],
  );
  const onSelectTrashBook = useCallback(
    (id: string) => {
      void navigate({
        search: (current) => ({
          ...current,
          book: id || undefined,
          contact: id ? undefined : current.contact,
          reveal: undefined,
        }),
        replace: true,
        resetScroll: false,
      });
    },
    [navigate],
  );
  const onAllBooksTaken = useCallback(() => {
    void navigate({
      search: (current) => ({ ...current, books: undefined }),
      replace: true,
      resetScroll: false,
    });
  }, [navigate]);
  const onSelectContact = useCallback(
    (id: string, options?: { push?: boolean }) => {
      void navigate({
        search: (current) => ({
          ...current,
          contact: id || undefined,
          book: id ? undefined : current.book,
          reveal: undefined,
        }),
        replace: !options?.push,
        resetScroll: false,
      });
    },
    [navigate],
  );
  const onQueryChange = useCallback(
    (query: string) => {
      void navigate({
        search: (current) => ({ ...current, q: query || undefined, reveal: undefined }),
        replace: true,
        resetScroll: false,
      });
    },
    [navigate],
  );

  return (
    <LazyContactsApp
      userID={userID}
      contactID={contact ?? ''}
      trashBookID={book ?? ''}
      query={q ?? ''}
      allBooks={books === 'all'}
      reveal={reveal === '1'}
      onRevealTaken={onRevealTaken}
      trashView={view === 'trash'}
      onTrashViewChange={onTrashViewChange}
      onSelectTrashBook={onSelectTrashBook}
      onAllBooksTaken={onAllBooksTaken}
      onSelectContact={onSelectContact}
      onQueryChange={onQueryChange}
    />
  );
});

const TasksSlot = memo(function TasksSlot({
  userID,
  snapshot,
}: {
  userID: string;
  snapshot: FrozenAppRouteSnapshot;
}) {
  return (
    <LazyTasksApp
      userID={userID}
      search={snapshot.appSearch as TasksSearch}
      taskRef={snapshot.params.taskRef}
    />
  );
});

const NotesSlot = memo(function NotesSlot({
  userID,
  snapshot,
}: {
  userID: string;
  snapshot: FrozenAppRouteSnapshot;
}) {
  const openingLine = typeof snapshot.search.line === 'number' ? snapshot.search.line : undefined;
  return (
    <LazyNotesApp
      userID={userID}
      search={snapshot.appSearch as NoteSearchParams}
      noteId={snapshot.params.noteId}
      openingLine={openingLine}
    />
  );
});

const DriveSlot = memo(function DriveSlot({
  userID,
  snapshot,
}: {
  userID: string;
  snapshot: FrozenAppRouteSnapshot;
}) {
  const { folder, view, file, preview, select, q, tags, type, scope, hidden, sort } =
    snapshot.appSearch as DriveSearch;
  const search = useMemo(
    () => ({ q, tags, type, scope, hidden: preview ? undefined : hidden, sort }),
    [q, tags, type, scope, preview, hidden, sort],
  );
  return (
    <LazyDriveApp
      userID={userID}
      folder={folder}
      view={view}
      file={file}
      preview={preview}
      select={select}
      showHiddenPreview={preview ? hidden : undefined}
      search={search}
    />
  );
});

const CoreAppSlotBody = memo(function CoreAppSlotBody({
  app,
  userID,
  snapshot,
}: {
  app: CoreAppId;
  userID: string;
  snapshot: FrozenAppRouteSnapshot;
}) {
  switch (app) {
    case 'mail':
      return <MailSlot userID={userID} snapshot={snapshot} />;
    case 'calendar':
      return <CalendarSlot userID={userID} snapshot={snapshot} />;
    case 'contacts':
      return <ContactsSlot userID={userID} snapshot={snapshot} />;
    case 'tasks':
      return <TasksSlot userID={userID} snapshot={snapshot} />;
    case 'notes':
      return <NotesSlot userID={userID} snapshot={snapshot} />;
    case 'drive':
      return <DriveSlot userID={userID} snapshot={snapshot} />;
  }
});

function AppActivitySlot({
  app,
  userID,
  active,
  snapshot,
}: {
  app: CoreAppId;
  userID: string;
  active: boolean;
  snapshot: FrozenAppRouteSnapshot;
}) {
  const slotRef = useRef<HTMLDivElement | null>(null);
  const scrollStoreRef = useRef<SlotScrollStore | null>(null);
  if (scrollStoreRef.current === null) {
    scrollStoreRef.current = createSlotScrollStore();
  }
  const scrollStore = scrollStoreRef.current;
  scrollStore.active = active;

  const slotResourcesRef = useRef(new Set<PreservedSlotResource>());
  const registerSlotResource = useCallback<RegisterSlotResource>((resource) => {
    const resources = slotResourcesRef.current;
    resources.add(resource);
    return () => {
      resources.delete(resource);
    };
  }, []);

  const routeKey = normalizedAppRouteKey(snapshot);

  // Sweep any preserved resource whose DOM host was replaced while this slot
  // was hidden (React does not re-run effect cleanups when deleting an already-
  // hidden Fiber, so sweeping after commits guarantees zero leaked editors or sessions).
  useEffect(() => {
    const resources = slotResourcesRef.current;
    for (const resource of [...resources]) {
      if (resource.isAttached && !resource.isAttached()) {
        resources.delete(resource);
        resource.destroy();
      }
    }
  }, [active, routeKey, snapshot.historyKey]);

  useEffect(() => {
    const resources = slotResourcesRef.current;
    const onPageHide = (event: PageTransitionEvent) => {
      if (event.persisted) return;
      for (const resource of [...resources]) {
        resource.onPageHide?.();
      }
    };
    if (typeof window !== 'undefined') {
      window.addEventListener('pagehide', onPageHide);
    }
    return () => {
      if (typeof window !== 'undefined') {
        window.removeEventListener('pagehide', onPageHide);
      }
      for (const resource of [...resources]) {
        resource.destroy();
      }
      resources.clear();
    };
  }, []);

  return (
    <PreHideScrollCapture active={active} routeKey={routeKey} slotRef={slotRef} store={scrollStore}>
      <div
        ref={slotRef}
        className="app-activity-slot"
        data-app={app}
        data-activity-state={active ? 'visible' : 'hidden'}
        aria-hidden={active ? undefined : true}
        inert={active ? undefined : true}
      >
        <AppActivitySlotLifecycleContext.Provider value={registerSlotResource}>
          <AppActivityContext.Provider value={snapshot}>
            <Activity mode={active ? 'visible' : 'hidden'}>
              <ActivityScrollRestorer slotRef={slotRef} store={scrollStore} routeKey={routeKey} />
              <AppSlotErrorBoundary app={app}>
                <Suspense fallback={<WorkspacePending />}>
                  <CoreAppSlotBody app={app} userID={userID} snapshot={snapshot} />
                </Suspense>
              </AppSlotErrorBoundary>
            </Activity>
          </AppActivityContext.Provider>
        </AppActivitySlotLifecycleContext.Provider>
      </div>
    </PreHideScrollCapture>
  );
}

interface HostState {
  mounted: readonly CoreAppId[];
  snapshots: Partial<Record<CoreAppId, FrozenAppRouteSnapshot>>;
}

function sameMountedList(a: readonly CoreAppId[], b: readonly CoreAppId[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function reconcileHostState(
  prev: HostState,
  activeMatch: FrozenAppRouteSnapshot | null,
  slotLimit: number,
): HostState {
  const activeApp = activeMatch?.app ?? null;
  const nextMounted = touchMountedApps(prev.mounted, activeApp, slotLimit);
  const mountedChanged = !sameMountedList(prev.mounted, nextMounted);
  const mountedSet = new Set(nextMounted);

  let snapshotsChanged = false;
  const nextSnapshots: Partial<Record<CoreAppId, FrozenAppRouteSnapshot>> = {};

  for (const app of nextMounted) {
    const existing = prev.snapshots[app];
    if (activeMatch && app === activeApp) {
      if (snapshotsEqual(existing, activeMatch)) {
        nextSnapshots[app] = existing!;
      } else {
        nextSnapshots[app] = activeMatch;
        snapshotsChanged = true;
      }
    } else if (existing) {
      if (existing.active) {
        nextSnapshots[app] = { ...existing, active: false };
        snapshotsChanged = true;
      } else {
        nextSnapshots[app] = existing;
      }
    }
  }

  for (const key of Object.keys(prev.snapshots) as CoreAppId[]) {
    if (!mountedSet.has(key)) {
      snapshotsChanged = true;
    }
  }

  if (!mountedChanged && !snapshotsChanged) {
    return prev;
  }

  return {
    mounted: mountedChanged ? nextMounted : prev.mounted,
    snapshots: snapshotsChanged ? nextSnapshots : prev.snapshots,
  };
}

/**
 * Returns the currently matched core App snapshot from TanStack Router, or
 * `null` when the active route is User Settings, Admin, or a redirect/handler
 * route that should render through `<Outlet />`.
 */
export function useActiveCoreAppMatch(): FrozenAppRouteSnapshot | null {
  const matches = useRouterState({ select: (state) => state.matches });
  const location = useRouterState({ select: (state) => state.location });
  const resolvedLocation = useRouterState({ select: (state) => state.resolvedLocation });
  return useMemo(
    () => matchCoreAppFromMatches(matches, location, resolvedLocation),
    [matches, location, resolvedLocation],
  );
}

export function AppActivityHost({
  userID,
  activeMatch,
}: {
  userID: string;
  activeMatch: FrozenAppRouteSnapshot | null;
}) {
  const isPhone = useIsPhone();
  const slotLimit = resolveActivitySlotLimit(isPhone);
  const [hostState, setHostState] = useState<HostState>(() =>
    reconcileHostState({ mounted: [], snapshots: {} }, activeMatch, slotLimit),
  );

  const nextState = reconcileHostState(hostState, activeMatch, slotLimit);
  if (nextState !== hostState) {
    setHostState(nextState);
  }

  const activeApp = activeMatch?.app ?? null;
  const [firstActiveApp, setFirstActiveApp] = useState<CoreAppId | null>(activeApp);
  if (firstActiveApp === null && activeApp !== null) {
    setFirstActiveApp(activeApp);
  }

  useEffect(() => {
    if (firstActiveApp === null) return;
    return scheduleIdleAppPreload({
      activeApp: firstActiveApp,
      preload: preloadAppChunk,
    });
  }, [firstActiveApp]);

  const mountedSet = useMemo(() => new Set(nextState.mounted), [nextState.mounted]);

  return (
    <>
      {CORE_APP_IDS.map((app) => {
        if (!mountedSet.has(app)) return null;
        const snapshot = nextState.snapshots[app];
        if (!snapshot) return null;
        return (
          <AppActivitySlot
            key={app}
            app={app}
            userID={userID}
            active={activeApp === app}
            snapshot={snapshot}
          />
        );
      })}
    </>
  );
}
