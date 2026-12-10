/*
 * Lightweight Workspace shell stub for Workbench and its Header toggle.
 *
 * Imports ZERO Pillar UI, Pillar CSS, CodeMirror, or drag-and-drop libraries.
 * Publishes `--workbench-offset` on `:root` while open on desktop and lazily
 * loads `workbench-drawer.tsx` on first open or cross-pillar trigger.
 */
import { useQuery } from '@tanstack/react-query';
import { useLocation } from '@tanstack/react-router';
import { PanelRight } from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Tip } from '../components/ui/icon-button';
import { LazyBoundary, lazyComponent } from '../components/ui/lazy-boundary';
import { useMediaQuery } from '../notes/use-media-query';
import type { HeaderSlotProps } from '../shell/header-slots';
import { shortcutBinding } from '../shortcuts/registry';
import { taskCountsQuery, useTasksTimezone } from '../tasks/api/counts';
import {
  canDockWorkbench,
  clampWorkbenchWidth,
  isWorkbenchDocked,
  requestToggleWorkbench,
  shouldMountWorkbenchDrawer,
  useWorkbenchStore,
  WORKBENCH_DRAWER_ID,
  WORKBENCH_PHONE_MEDIA_QUERY,
} from './workbench-store';
import './workbench-stub.css';

const loadWorkbenchDrawer = () => import('./workbench-drawer');
const LazyWorkbenchDrawer = lazyComponent(loadWorkbenchDrawer);

function readViewportWidth(): number {
  return typeof window !== 'undefined' && Number.isFinite(window.innerWidth) && window.innerWidth > 0
    ? window.innerWidth
    : 1440;
}

function readIsPhoneViewport(): boolean {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia(WORKBENCH_PHONE_MEDIA_QUERY).matches
    : false;
}

/**
 * Workspace Header Workbench toggle button with open-task count badge and
 * `Ctrl+]` shortcut tooltip. Visible on desktop across all Pillars including
 * `/tasks`; hidden on phones (`<768px`).
 */
export function WorkbenchToggle({ user, shortcuts }: HeaderSlotProps) {
  const isPhone = useMediaQuery(WORKBENCH_PHONE_MEDIA_QUERY);
  const open = useWorkbenchStore((s) => s.open);
  const timezone = useTasksTimezone(user.id);
  const { data: counts } = useQuery({
    ...taskCountsQuery(user.id, timezone),
    enabled: !isPhone,
  });

  const count = counts?.today_count ?? 0;
  const countLabel = count > 99 ? '99+' : String(count);
  const binding = shortcutBinding('shell.toggleWorkbench', shortcuts);
  const ariaLabel = count > 0 ? `Workbench, ${count} due today` : 'Workbench';

  return (
    <Tip side="bottom" label="Workbench" shortcut={binding}>
      <button
        type="button"
        className="workbench-toggle"
        data-testid="workbench-toggle"
        aria-expanded={open && !isPhone}
        aria-controls={open && !isPhone ? WORKBENCH_DRAWER_ID : undefined}
        aria-label={ariaLabel}
        onClick={() => requestToggleWorkbench()}
      >
        <span className="workbench-toggle-circle" aria-hidden="true">
          <PanelRight size={18} strokeWidth={1.6} aria-hidden="true" />
          {count > 0 && (
            <span className="workbench-toggle-count" data-testid="workbench-toggle-count">
              {countLabel}
            </span>
          )}
        </span>
      </button>
    </Tip>
  );
}

/**
 * Resets transient in-memory Workbench overlays after a LazyBoundary crash
 * without invoking store open/close actions (so persisted `pinned` and
 * `pinnedOpen` preferences in localStorage are never overwritten).
 */
export function resetWorkbenchAfterCrash(): void {
  useWorkbenchStore.setState({
    open: false,
    openTaskRef: null,
    quickAddRequest: null,
    phoneQuickAddOpen: false,
    addToTaskPickerOpen: false,
  });
}

/**
 * Mounted once in WorkspaceChrome. Keeps the initial shell bundle lightweight
 * while hydrating persisted width, publishing `--workbench-offset` on `:root`
 * when open on desktop, and lazy-loading `WorkbenchDrawer` on demand.
 */
export function WorkbenchStub({ userID }: { userID: string }) {
  const pathname = useLocation({ select: (location) => location.pathname });
  const isPhone = useMediaQuery(WORKBENCH_PHONE_MEDIA_QUERY);
  const [viewportWidth, setViewportWidth] = useState(readViewportWidth);

  const open = useWorkbenchStore((s) => s.open);
  const pinned = useWorkbenchStore((s) => s.pinned);
  const width = useWorkbenchStore((s) => s.width);
  const openTaskRef = useWorkbenchStore((s) => s.openTaskRef);
  const quickAddRequest = useWorkbenchStore((s) => s.quickAddRequest);
  const phoneQuickAddOpen = useWorkbenchStore((s) => s.phoneQuickAddOpen);
  const addToTaskPickerOpen = useWorkbenchStore((s) => s.addToTaskPickerOpen);
  const setOpenTaskRef = useWorkbenchStore((s) => s.setOpenTaskRef);
  const closePhoneQuickAdd = useWorkbenchStore((s) => s.closePhoneQuickAdd);
  const setAddToTaskPickerOpen = useWorkbenchStore((s) => s.setAddToTaskPickerOpen);

  useLayoutEffect(() => {
    const currentWidth = readViewportWidth();
    const currentIsPhone = readIsPhoneViewport();
    useWorkbenchStore.getState().hydrateUser(userID, undefined, {
      viewportWidth: currentWidth,
      isPhone: currentIsPhone,
    });
    const hydrated = useWorkbenchStore.getState();
    if (hydrated.open && hydrated.pinned && canDockWorkbench(currentWidth) && !currentIsPhone) {
      void loadWorkbenchDrawer();
    }
  }, [userID]);

  useEffect(() => {
    const onResize = () => setViewportWidth(readViewportWidth());
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  const effectiveWidth = clampWorkbenchWidth(width, viewportWidth);
  const isDocked = isWorkbenchDocked({ open, isPhone, pinned, viewportWidth });

  useLayoutEffect(() => {
    const root = document.documentElement;
    if (open && !isPhone) {
      root.style.setProperty('--workbench-offset', `${effectiveWidth}px`);
    } else {
      root.style.removeProperty('--workbench-offset');
    }
    if (isDocked) {
      root.style.setProperty('--workbench-docked-offset', `${effectiveWidth}px`);
    } else {
      root.style.removeProperty('--workbench-docked-offset');
    }
    return () => {
      root.style.removeProperty('--workbench-offset');
      root.style.removeProperty('--workbench-docked-offset');
    };
  }, [effectiveWidth, isDocked, isPhone, open]);

  // Clear transient cross-pillar dialog overlays on route change while keeping
  // Workbench open state intact across Pillar navigation.
  const prevPathnameRef = useRef(pathname);
  useEffect(() => {
    if (prevPathnameRef.current === pathname) return;
    prevPathnameRef.current = pathname;
    const state = useWorkbenchStore.getState();
    if (state.openTaskRef !== null) setOpenTaskRef(null);
    if (state.phoneQuickAddOpen) closePhoneQuickAdd();
    if (state.addToTaskPickerOpen) setAddToTaskPickerOpen(false);
  }, [closePhoneQuickAdd, pathname, setAddToTaskPickerOpen, setOpenTaskRef]);

  const shouldMountNow = shouldMountWorkbenchDrawer({
    isPhone,
    open,
    openTaskRef,
    quickAddRequest,
    phoneQuickAddOpen,
    addToTaskPickerOpen,
  });

  const [drawerMounted, setDrawerMounted] = useState(false);
  useEffect(() => {
    if (shouldMountNow && !drawerMounted) {
      setDrawerMounted(true);
    }
  }, [drawerMounted, shouldMountNow]);

  if (!drawerMounted && !shouldMountNow) {
    return null;
  }

  const resetKey = `${open}:${openTaskRef ?? ''}:${quickAddRequest?.id ?? ''}:${phoneQuickAddOpen}:${addToTaskPickerOpen}`;

  return (
    <LazyBoundary
      label="Workbench"
      resetKey={resetKey}
      onError={resetWorkbenchAfterCrash}
    >
      <LazyWorkbenchDrawer userID={userID} viewportWidth={viewportWidth} isPhone={isPhone} />
    </LazyBoundary>
  );
}
