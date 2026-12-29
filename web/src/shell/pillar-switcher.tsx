/*
 * Fast Alt+Tab-style most-recently-visited Pillar switcher.
 *
 * Triggered with `Ctrl+\`` (forward) and `Ctrl+Shift+\`` (backward) — or a
 * user-customized `nav.switchPillar` binding — plus `Ctrl+Tab` / `Ctrl+Shift+Tab`
 * in installed standalone PWA windows.
 *
 * Intentionally renders as a non-modal overlay (`data-pillar-switcher=""`, not
 * `<dialog open>` or `.dialog[data-open]`) and listens in the bubble phase
 * while closed so shortcut recording in User Settings blocks it cleanly via
 * `event.stopPropagation()`.
 */
import { useNavigate } from '@tanstack/react-router';
import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type MutableRefObject,
} from 'react';
import {
  createShortcutMatcher,
  equivalentStroke,
  keyboardStrokes,
  parseBinding,
  physicalKey,
  pillarScopeForPath,
  shortcutBinding,
  type KeyboardLayout,
  type KeyPress,
  type ShortcutDefinition,
} from '../shortcuts/registry';
import {
  keyboardLayout,
  shortcutTargetKind,
  type ShortcutTargetKind,
} from '../shortcuts/use-shortcuts';
import { hasVisibleElement } from '../lib/overlay-selectors';
import { shellNavigationProps } from './chrome';
import { pillars, type Pillar } from './pillars';
import './pillar-switcher.css';

export type PillarPath = Pillar['path'];
export type SwitcherDirection = 'forward' | 'backward';
export type HoldModifier = 'Control' | 'Alt' | 'Meta';

export const DEFAULT_PILLAR_ORDER: readonly PillarPath[] = pillars.map((pillar) => pillar.path);

const pillarByPath: Readonly<Record<PillarPath, Pillar>> = Object.fromEntries(
  pillars.map((pillar) => [pillar.path, pillar]),
) as Record<PillarPath, Pillar>;

const validPillarPaths = new Set<string>(DEFAULT_PILLAR_ORDER);

const STORAGE_KEY_PREFIX = 'outpost.pillar-mru:';

const physicalSymbolKeys: Record<string, string> = {
  Backquote: '`',
  BracketLeft: '[',
  BracketRight: ']',
};

/** Maps a route pathname to its Pillar root path, or null outside the 6 Pillars. */
export function pillarPathForPathname(pathname: string): PillarPath | null {
  for (const pillar of pillars) {
    if (pathname === pillar.path || pathname.startsWith(pillar.path + '/')) {
      return pillar.path;
    }
  }
  return null;
}

/**
 * Normalizes a persisted or initial Pillar order to contain all 6 Pillars
 * uniquely in Navigation Rail fallback order, promoting `activePillar` (when
 * inside one) to index 0.
 */
export function normalizePillarOrder(
  order: readonly string[] | null | undefined,
  activePillar: PillarPath | null,
): PillarPath[] {
  const seen = new Set<PillarPath>();
  const result: PillarPath[] = [];
  if (activePillar) {
    seen.add(activePillar);
    result.push(activePillar);
  }
  if (order) {
    for (const candidate of order) {
      if (validPillarPaths.has(candidate) && !seen.has(candidate as PillarPath)) {
        const path = candidate as PillarPath;
        seen.add(path);
        result.push(path);
      }
    }
  }
  for (const path of DEFAULT_PILLAR_ORDER) {
    if (!seen.has(path)) {
      seen.add(path);
      result.push(path);
    }
  }
  return result;
}

/** Promotes `activePillar` to index 0, keeping the relative order of the rest. */
export function promotePillar(
  order: readonly PillarPath[],
  activePillar: PillarPath | null,
): PillarPath[] {
  if (!activePillar) return normalizePillarOrder(order, null);
  if (order.length === DEFAULT_PILLAR_ORDER.length && order[0] === activePillar) {
    return [...order];
  }
  return normalizePillarOrder(order, activePillar);
}

/**
 * Initial highlighted index when the switcher opens:
 * - Inside a Pillar: index 1 (previous Pillar) on forward, last index on reverse.
 * - Outside a Pillar (e.g. /settings, /admin): index 0 (MRU Pillar / Mail) on forward,
 *   last index on reverse.
 */
export function initialSwitcherIndex(
  activePillar: PillarPath | null,
  direction: SwitcherDirection,
  count = DEFAULT_PILLAR_ORDER.length,
): number {
  if (count <= 1) return 0;
  if (direction === 'backward') return count - 1;
  return activePillar === null ? 0 : 1;
}

export function stepSwitcherIndex(
  index: number,
  delta: 1 | -1,
  count = DEFAULT_PILLAR_ORDER.length,
): number {
  if (count <= 0) return 0;
  return (((index + delta) % count) + count) % count;
}

export interface SwitcherKeyEvent extends KeyPress {
  defaultPrevented?: boolean;
  isComposing?: boolean;
  repeat?: boolean;
}

export interface SwitcherTriggerMatch {
  direction: SwitcherDirection;
  holdModifiers: readonly HoldModifier[];
  hasNonShiftModifier: boolean;
  isShiftReverse?: boolean;
}

/**
 * Checks whether a keydown event triggers the Pillar switcher — either via the
 * configured single-stroke `nav.switchPillar` binding (forward or +Shift
 * reverse) or via PWA `Ctrl+Tab` / `Ctrl+Shift+Tab`.
 */
export function matchPillarSwitcherTrigger(
  event: SwitcherKeyEvent,
  binding: string,
  layout?: KeyboardLayout,
  allowPlainShiftReverse = false,
): SwitcherTriggerMatch | null {
  if (event.getModifierState?.('AltGraph')) return null;

  // Standalone PWA windows can deliver Ctrl+Tab / Ctrl+Shift+Tab directly.
  // Never match plain Tab, Shift+Tab, or Alt/Meta+Tab so focus traversal is untouched.
  if (event.ctrlKey && !event.altKey && !event.metaKey && event.key === 'Tab') {
    return {
      direction: event.shiftKey ? 'backward' : 'forward',
      holdModifiers: ['Control'],
      hasNonShiftModifier: true,
    };
  }

  const strokes = parseBinding(binding);
  if (!strokes || strokes.length !== 1) return null;
  const rawStroke = strokes[0]!;
  const parts = rawStroke.split('+');
  const targetKey = parts.pop()!;
  const mods = new Set(parts);

  const needsMod = mods.has('mod');
  const needsCtrl = mods.has('ctrl');
  const needsMeta = mods.has('meta');
  const needsAlt = mods.has('alt');
  const needsShift = mods.has('shift');

  const holdModifiers: HoldModifier[] = [];
  if (needsMod) {
    if (event.ctrlKey === event.metaKey) return null;
    if (event.altKey !== needsAlt) return null;
    holdModifiers.push(event.ctrlKey ? 'Control' : 'Meta');
    if (needsAlt) holdModifiers.push('Alt');
  } else {
    if (event.ctrlKey !== needsCtrl || event.metaKey !== needsMeta || event.altKey !== needsAlt) {
      return null;
    }
    if (needsCtrl) holdModifiers.push('Control');
    if (needsMeta) holdModifiers.push('Meta');
    if (needsAlt) holdModifiers.push('Alt');
  }

  const hasNonShiftModifier = holdModifiers.length > 0;

  if (needsShift) {
    if (!event.shiftKey) return null;
    const candidates = keyboardStrokes(event, layout);
    if (!candidates.some((candidate) => equivalentStroke(candidate, rawStroke))) return null;
    return { direction: 'forward', holdModifiers, hasNonShiftModifier };
  }

  if (!event.shiftKey) {
    const candidates = keyboardStrokes(event, layout);
    if (candidates.some((candidate) => equivalentStroke(candidate, rawStroke))) {
      return { direction: 'forward', holdModifiers, hasNonShiftModifier };
    }
    if (targetKey === '`' && (event.code === 'Backquote' || event.key === '`')) {
      return { direction: 'forward', holdModifiers, hasNonShiftModifier };
    }
    return null;
  }

  // Shift added to a non-Shift binding reverses direction.
  if (!hasNonShiftModifier && !allowPlainShiftReverse) return null;

  const normalizedKey = event.key === ' ' ? 'space' : event.key.toLowerCase();
  const keyMatchesReverse =
    (targetKey === '`' && (event.code === 'Backquote' || event.key === '~' || event.key === '`')) ||
    physicalSymbolKeys[event.code] === targetKey ||
    physicalKey(event.code, layout) === targetKey ||
    normalizedKey === targetKey;

  if (!keyMatchesReverse) return null;
  return { direction: 'backward', holdModifiers, hasNonShiftModifier, isShiftReverse: true };
}

export function releasedHeldModifier(
  holdModifiers: readonly HoldModifier[],
  event: Pick<KeyboardEvent, 'key' | 'ctrlKey' | 'altKey' | 'metaKey'>,
): boolean {
  for (const mod of holdModifiers) {
    if (event.key === mod) return true;
    if (mod === 'Control' && !event.ctrlKey) return true;
    if (mod === 'Alt' && !event.altKey) return true;
    if (mod === 'Meta' && !event.metaKey) return true;
  }
  return false;
}

export interface PillarSwitcherState {
  open: boolean;
  order: readonly PillarPath[];
  selectedIndex: number;
  holdModifiers: readonly HoldModifier[];
  activePillar: PillarPath | null;
}

export interface PillarSwitcherHost {
  navigate: (path: PillarPath) => void;
  onOpen?: () => void;
  hasBlockingDialog?: () => boolean;
  isRecordingShortcut?: () => boolean;
  /** True when another active shortcut claims this stroke (prevents implicit Shift-reverse from shadowing it). */
  hasOtherShortcutMatch?: (event: SwitcherKeyEvent) => boolean;
  getLayout?: () => KeyboardLayout | undefined;
  persistOrder?: (order: readonly PillarPath[]) => void;
}

const modifierOnlyKeys = new Set(['Control', 'Meta', 'Alt', 'Shift']);

export interface PillarSwitcherKeyOutcome {
  handled: boolean;
  preventDefault: boolean;
  stopPropagation: boolean;
}

const NOT_HANDLED: PillarSwitcherKeyOutcome = {
  handled: false,
  preventDefault: false,
  stopPropagation: false,
};

const HANDLED: PillarSwitcherKeyOutcome = {
  handled: true,
  preventDefault: true,
  stopPropagation: true,
};

function ordersEqual(a: readonly PillarPath[], b: readonly PillarPath[]): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

export function createPillarSwitcherController(
  initial: {
    pathname: string;
    binding: string;
    initialOrder?: readonly string[] | null;
  },
  host: PillarSwitcherHost,
) {
  let currentPathname = initial.pathname;
  let binding = initial.binding;
  let activePillar = pillarPathForPathname(initial.pathname);
  let mruOrder = normalizePillarOrder(initial.initialOrder, activePillar);

  let state: PillarSwitcherState = {
    open: false,
    order: mruOrder,
    selectedIndex: 0,
    holdModifiers: [],
    activePillar,
  };

  const listeners = new Set<() => void>();

  function emit(next: PillarSwitcherState) {
    state = next;
    for (const listener of listeners) listener();
  }

  function openSwitcher(direction: SwitcherDirection, holdModifiers: readonly HoldModifier[]) {
    const order = [...mruOrder];
    const selectedIndex = initialSwitcherIndex(activePillar, direction, order.length);
    host.onOpen?.();
    emit({
      open: true,
      order,
      selectedIndex,
      holdModifiers: [...holdModifiers],
      activePillar,
    });
  }

  function cancel() {
    if (!state.open) return;
    emit({
      open: false,
      order: mruOrder,
      selectedIndex: 0,
      holdModifiers: [],
      activePillar,
    });
  }

  function commit(targetPath?: PillarPath) {
    if (!state.open) return;
    const chosen = targetPath ?? state.order[state.selectedIndex];
    const current = activePillar;
    emit({
      open: false,
      order: mruOrder,
      selectedIndex: 0,
      holdModifiers: [],
      activePillar,
    });
    if (chosen && chosen !== current) {
      host.navigate(chosen);
    }
  }

  function syncPathname(pathname: string) {
    if (pathname === currentPathname) return;
    currentPathname = pathname;
    const nextActive = pillarPathForPathname(pathname);
    activePillar = nextActive;
    const nextOrder = promotePillar(mruOrder, nextActive);
    const orderChanged = !ordersEqual(mruOrder, nextOrder);
    mruOrder = nextOrder;
    if (orderChanged) host.persistOrder?.(mruOrder);
    if (state.open || orderChanged || state.activePillar !== nextActive) {
      emit({
        open: false,
        order: mruOrder,
        selectedIndex: 0,
        holdModifiers: [],
        activePillar,
      });
    }
  }

  function setBinding(nextBinding: string) {
    binding = nextBinding;
  }

  function openManual(direction: SwitcherDirection = 'forward') {
    if (host.isRecordingShortcut?.() || host.hasBlockingDialog?.()) return;
    openSwitcher(direction, []);
  }

  function handleKeyDown(
    event: SwitcherKeyEvent,
    targetKind: ShortcutTargetKind,
  ): PillarSwitcherKeyOutcome {
    if (!state.open) {
      if (
        event.defaultPrevented ||
        event.isComposing ||
        event.repeat ||
        event.getModifierState?.('AltGraph')
      ) {
        return NOT_HANDLED;
      }
      if (host.isRecordingShortcut?.() || host.hasBlockingDialog?.()) {
        return NOT_HANDLED;
      }
      const match = matchPillarSwitcherTrigger(event, binding, host.getLayout?.(), false);
      if (!match) return NOT_HANDLED;
      if (targetKind === 'text' && !match.hasNonShiftModifier) {
        return NOT_HANDLED;
      }
      // Do not let an implicit Shift-reverse variant (e.g. Alt+Shift+M when rebound
      // to Alt+M) shadow another explicitly bound shortcut while closed.
      if (match.isShiftReverse && host.hasOtherShortcutMatch?.(event)) {
        return NOT_HANDLED;
      }
      openSwitcher(match.direction, match.holdModifiers);
      return HANDLED;
    }

    // Switcher is open.
    if (event.isComposing || event.getModifierState?.('AltGraph')) {
      return NOT_HANDLED;
    }

    if (modifierOnlyKeys.has(event.key)) {
      return NOT_HANDLED;
    }

    if (event.key === 'Escape') {
      cancel();
      return HANDLED;
    }

    if (event.key === 'ArrowRight') {
      emit({
        ...state,
        selectedIndex: stepSwitcherIndex(state.selectedIndex, 1, state.order.length),
      });
      return HANDLED;
    }

    if (event.key === 'ArrowLeft') {
      emit({
        ...state,
        selectedIndex: stepSwitcherIndex(state.selectedIndex, -1, state.order.length),
      });
      return HANDLED;
    }

    if (event.key === 'Enter') {
      commit();
      return HANDLED;
    }

    const triggerMatch = matchPillarSwitcherTrigger(event, binding, host.getLayout?.(), true);
    if (triggerMatch) {
      if (!event.repeat) {
        const delta: 1 | -1 = triggerMatch.direction === 'forward' ? 1 : -1;
        emit({
          ...state,
          selectedIndex: stepSwitcherIndex(state.selectedIndex, delta, state.order.length),
        });
      }
      return HANDLED;
    }

    if (
      state.holdModifiers.length === 0 &&
      event.key === 'Tab' &&
      !event.ctrlKey &&
      !event.altKey &&
      !event.metaKey
    ) {
      const delta: 1 | -1 = event.shiftKey ? -1 : 1;
      emit({
        ...state,
        selectedIndex: stepSwitcherIndex(state.selectedIndex, delta, state.order.length),
      });
      return HANDLED;
    }

    // Swallow other non-modifier keys while open so they never leak to focused
    // Pillar handlers underneath (such as Drive's Delete key handler).
    return HANDLED;
  }

  function handleKeyUp(
    event: Pick<KeyboardEvent, 'key' | 'ctrlKey' | 'altKey' | 'metaKey'>,
  ): boolean {
    if (!state.open || state.holdModifiers.length === 0) return false;
    if (!releasedHeldModifier(state.holdModifiers, event)) return false;
    commit();
    return true;
  }

  return {
    getState: () => state,
    getOrder: () => mruOrder,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    syncPathname,
    setBinding,
    openManual,
    handleKeyDown,
    handleKeyUp,
    commit,
    cancel,
  };
}

function readStoredPillarOrder(userID: string): string[] | null {
  try {
    const raw = window.sessionStorage.getItem(STORAGE_KEY_PREFIX + userID);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === 'string')
      : null;
  } catch {
    return null;
  }
}

function writeStoredPillarOrder(userID: string, order: readonly PillarPath[]): void {
  try {
    window.sessionStorage.setItem(STORAGE_KEY_PREFIX + userID, JSON.stringify(order));
  } catch {
    // Session storage may be unavailable in restricted contexts; fall back to in-memory MRU.
  }
}

function isApplePlatform(): boolean {
  return typeof navigator !== 'undefined' && /Mac|iPhone|iPad/u.test(navigator.platform);
}

function formatHoldModifierLabel(modifiers: readonly HoldModifier[]): string {
  const apple = isApplePlatform();
  return modifiers
    .map((mod) => {
      if (mod === 'Control') return apple ? '⌃' : 'Ctrl';
      if (mod === 'Alt') return apple ? '⌥' : 'Alt';
      return apple ? '⌘' : 'Meta';
    })
    .join('+');
}

function hasBlockingModalDialog(): boolean {
  return hasVisibleElement('.dialog[data-open], dialog[open]:not([data-draft-editor])');
}

function isShortcutRecordingActive(): boolean {
  return Boolean(document.querySelector('.shortcut-keys[data-listening]'));
}

export function PillarSwitcher({
  userID,
  path,
  shortcuts,
  onOpen,
  onNavigatePillar,
  openManualRef,
}: {
  userID: string;
  path: string;
  shortcuts: readonly ShortcutDefinition[];
  onOpen: () => void;
  onNavigatePillar?: (target: PillarPath) => void;
  openManualRef?: MutableRefObject<((direction?: SwitcherDirection) => void) | null>;
}) {
  const navigate = useNavigate();
  const overlayRef = useRef<HTMLDivElement>(null);
  const onOpenRef = useRef(onOpen);
  const navigateRef = useRef(navigate);
  const onNavigatePillarRef = useRef(onNavigatePillar);
  useEffect(() => {
    onOpenRef.current = onOpen;
    navigateRef.current = navigate;
    onNavigatePillarRef.current = onNavigatePillar;
  }, [onOpen, navigate, onNavigatePillar]);

  const binding = shortcutBinding('nav.switchPillar', shortcuts);
  const otherShortcutMatcher = useMemo(() => {
    const others = shortcuts.filter((definition) => definition.id !== 'nav.switchPillar');
    return createShortcutMatcher(others, pillarScopeForPath(path));
  }, [shortcuts, path]);
  const otherShortcutMatcherRef = useRef(otherShortcutMatcher);
  useEffect(() => {
    otherShortcutMatcherRef.current = otherShortcutMatcher;
  }, [otherShortcutMatcher]);

  const [controller] = useState(() => {
    const stored = typeof window !== 'undefined' ? readStoredPillarOrder(userID) : null;
    const instance = createPillarSwitcherController(
      { pathname: path, binding, initialOrder: stored },
      {
        navigate: (target) => {
          if (onNavigatePillarRef.current) {
            onNavigatePillarRef.current(target);
            return;
          }
          void navigateRef.current({ to: target });
        },
        onOpen: () => onOpenRef.current(),
        hasBlockingDialog: hasBlockingModalDialog,
        isRecordingShortcut: isShortcutRecordingActive,
        hasOtherShortcutMatch: (event) => {
          const matcher = otherShortcutMatcherRef.current;
          matcher.reset();
          return matcher.press(keyboardStrokes(event, keyboardLayout()), 0) !== null;
        },
        getLayout: keyboardLayout,
        persistOrder: (order) => writeStoredPillarOrder(userID, order),
      },
    );
    if (typeof window !== 'undefined') {
      writeStoredPillarOrder(userID, instance.getOrder());
    }
    return instance;
  });

  useEffect(() => {
    controller.setBinding(binding);
  }, [controller, binding]);

  useEffect(() => {
    controller.syncPathname(path);
  }, [controller, path]);

  useEffect(() => {
    if (!openManualRef) return;
    openManualRef.current = (direction = 'forward') => controller.openManual(direction);
    return () => {
      openManualRef.current = null;
    };
  }, [controller, openManualRef]);

  const state = useSyncExternalStore(
    controller.subscribe,
    controller.getState,
    controller.getState,
  );

  // Attach listeners once for the lifetime of WorkspaceChrome so rapid
  // tap-and-release (`Ctrl+\`` down -> `Ctrl` up) never races React commits.
  useEffect(() => {
    // Bubble phase while CLOSED so shortcut recording in settings/shortcuts.tsx
    // blocks the switcher via `event.stopPropagation()`.
    const onBubbleKeyDown = (event: KeyboardEvent) => {
      if (controller.getState().open) return;
      const targetKind = shortcutTargetKind(event.composedPath()[0]);
      const outcome = controller.handleKeyDown(event, targetKind);
      if (outcome.preventDefault) event.preventDefault();
      if (outcome.stopPropagation) event.stopPropagation();
    };

    // Capture phase ONLY while OPEN so repeat taps, arrows, Enter, and Escape
    // never leak into focused editors (CodeMirror) or Pillar key handlers.
    const onCaptureKeyDown = (event: KeyboardEvent) => {
      if (!controller.getState().open) return;
      const targetKind = shortcutTargetKind(event.composedPath()[0]);
      const outcome = controller.handleKeyDown(event, targetKind);
      if (outcome.preventDefault) event.preventDefault();
      if (outcome.stopPropagation) event.stopPropagation();
    };

    const onKeyUp = (event: KeyboardEvent) => {
      if (!controller.getState().open) return;
      if (controller.handleKeyUp(event)) {
        event.preventDefault();
      }
    };

    const onBlur = () => {
      controller.cancel();
    };

    const onVisibilityChange = () => {
      if (document.visibilityState !== 'visible') {
        controller.cancel();
      }
    };

    const onPointerDown = (event: PointerEvent) => {
      if (!controller.getState().open) return;
      const target = event.target instanceof Element ? event.target : null;
      if (target && overlayRef.current?.contains(target)) return;
      controller.cancel();
    };

    window.addEventListener('keydown', onBubbleKeyDown);
    window.addEventListener('keydown', onCaptureKeyDown, true);
    window.addEventListener('keyup', onKeyUp, true);
    window.addEventListener('blur', onBlur);
    document.addEventListener('visibilitychange', onVisibilityChange);
    window.addEventListener('pointerdown', onPointerDown, true);

    return () => {
      window.removeEventListener('keydown', onBubbleKeyDown);
      window.removeEventListener('keydown', onCaptureKeyDown, true);
      window.removeEventListener('keyup', onKeyUp, true);
      window.removeEventListener('blur', onBlur);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.removeEventListener('pointerdown', onPointerDown, true);
    };
  }, [controller]);

  // Promote the overlay into the browser's top layer via popover="manual" while
  // open so it always renders above top-layer popovers like ComposeSheet and
  // reminder trays, while remaining non-modal (never <dialog open>).
  useLayoutEffect(() => {
    const el = overlayRef.current;
    if (!state.open || !el || typeof el.showPopover !== 'function') return;
    if (!el.matches(':popover-open')) {
      el.showPopover();
    }
    return () => {
      if (typeof el.hidePopover === 'function' && el.matches(':popover-open')) {
        el.hidePopover();
      }
    };
  }, [state.open]);

  if (!state.open) return null;

  const selectedPath = state.order[state.selectedIndex] ?? state.order[0]!;
  const selectedPillar = pillarByPath[selectedPath];
  const holdLabel =
    state.holdModifiers.length > 0 ? formatHoldModifierLabel(state.holdModifiers) : null;

  return (
    <div
      ref={overlayRef}
      popover="manual"
      className="pillar-switcher"
      data-pillar-switcher=""
      data-testid="pillar-switcher"
      role="dialog"
      aria-modal="false"
      aria-label="Switch app"
      {...shellNavigationProps}
    >
      <div
        className="pillar-switcher-list"
        role="listbox"
        aria-orientation="horizontal"
        aria-label="Recent apps"
      >
        {state.order.map((pillarPath, index) => {
          const pillar = pillarByPath[pillarPath];
          const Icon = pillar.icon;
          const selected = index === state.selectedIndex;
          const current = pillar.path === state.activePillar;
          return (
            <button
              key={pillar.path}
              type="button"
              role="option"
              tabIndex={-1}
              className="pillar-switcher-item"
              aria-selected={selected}
              data-pillar={pillar.path.slice(1)}
              data-selected={selected || undefined}
              data-current={current || undefined}
              onPointerDown={(event) => {
                if (event.button !== 0) return;
                event.preventDefault();
                // macOS turns Control+Left-Click into a contextmenu event and never fires `click`,
                // so commit immediately on macOS Ctrl+Click; everywhere else commit on `click`
                // so unmounting cannot leave a stray click on the destination page.
                if (event.ctrlKey && isApplePlatform()) {
                  controller.commit(pillar.path);
                }
              }}
              onContextMenu={(event) => event.preventDefault()}
              onClick={() => controller.commit(pillar.path)}
            >
              <span className="pillar-switcher-icon" aria-hidden="true">
                <Icon size={22} />
              </span>
              <span className="pillar-switcher-label">{pillar.title}</span>
            </button>
          );
        })}
      </div>

      <div className="pillar-switcher-hint" aria-hidden="true">
        {holdLabel ? (
          <>
            <span>
              Release <kbd>{holdLabel}</kbd> to switch
            </span>
            <span className="pillar-switcher-sep">·</span>
            <span>
              <kbd>Shift</kbd> reverses
            </span>
            <span className="pillar-switcher-sep">·</span>
            <span>
              <kbd>Esc</kbd> cancels
            </span>
          </>
        ) : (
          <>
            <span>
              <kbd>←</kbd> <kbd>→</kbd> or <kbd>Tab</kbd> to choose
            </span>
            <span className="pillar-switcher-sep">·</span>
            <span>
              <kbd>Enter</kbd> switches
            </span>
            <span className="pillar-switcher-sep">·</span>
            <span>
              <kbd>Esc</kbd> cancels
            </span>
          </>
        )}
      </div>

      <span className="sr-only" role="status" aria-live="polite">
        {selectedPillar.title}
      </span>
    </div>
  );
}
