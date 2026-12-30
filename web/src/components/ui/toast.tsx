/*
 * Toasts: short notices at the bottom of the screen, with an optional action.
 *
 *   showToast({ message: 'Archived 3 conversations', action: { label: 'Undo', run: undoArchive } });
 *   showToast({ message: 'Link copied' });
 *   const id = showToast({ message: 'Uploading…', duration: 0 });  // stays until closed
 *   closeToast(id);
 *
 * `showToast` works from anywhere (event handlers, mutation callbacks), not
 * only inside components. It returns the toast's id; pass `id` to replace a
 * toast in place instead of stacking another one.
 *
 * - An action closes its toast and then runs. An action labelled "Undo" (or
 *   any action with `undo: true`) is also what the global Undo shortcut (Z by
 *   default, `shell.undo` in the registry, and Ctrl+Z or Cmd+Z) runs, for the
 *   newest such toast.
 *   Only offer actions that the screen also offers some other way.
 * - `duration` is in milliseconds: 5 s by default, 8 s when there is an
 *   action, 0 to stay until closed. Hovering or focusing the stack pauses it.
 * - `onClose` runs once the toast closes, however it closed; `acted` says
 *   whether its action ran. A held change can be sent from it.
 * - Toasts are announced politely to screen readers (`priority: 'high'` for
 *   errors announces at once). F6 moves focus into the stack.
 * - The stack sits bottom-centre on desktop, clear of the Activity pill and the
 *   docked compose window, and above the bottom tab bar on phone.
 *
 * `<ToastHost shortcuts={...} />` is mounted once by the workspace shell.
 */
import { Toast } from '@base-ui/react/toast';
import { CircleAlert, X } from 'lucide-react';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type FocusEvent,
  type ReactNode,
  type RefObject,
} from 'react';
import type { ShortcutDefinition } from '../../shortcuts/registry';
import { hasVisibleElement } from '../../lib/overlay-selectors';
import { isEditingTarget, useShortcuts } from '../../shortcuts/use-shortcuts';
import './toast.css';

export {
  formatBulkTrashToast,
  formatSeriesTrashToast,
  formatSingleTrashToast,
  type TrashToastCopy,
} from './trash-toast';

export const TOAST_INFO_DURATION_MS = 5000;
export const TOAST_ACTION_DURATION_MS = 8000;
export const TOAST_MAX_VISIBLE = 2;

export interface ToastAction {
  label: string;
  run: () => void | Promise<void>;
  /** Whether the Undo shortcut runs this action. Defaults to `label === 'Undo'`. */
  undo?: boolean;
  /** Visual emphasis for inline actions (default: 'accent'). */
  variant?: 'accent' | 'subtle';
}

export interface ToastTitleParts {
  prefix: string;
  /** Segment that truncates with CSS ellipsis while prefix, suffix, and actions stay on one line. */
  truncate: string;
  suffix: string;
}

export interface ToastOptions {
  message: string;
  /** Optional single-line structured title that truncates only its middle segment. */
  titleParts?: ToastTitleParts;
  /** A second, quieter line. */
  detail?: string;
  action?: ToastAction;
  /** Multiple inline actions (e.g., Accept / Maybe / Keep private on restore toast). */
  actions?: readonly ToastAction[];
  /** Milliseconds before it closes; 0 keeps it until closed. */
  duration?: number;
  tone?: 'neutral' | 'error';
  /** Announce at once rather than politely. Errors default to this. */
  priority?: 'low' | 'high';
  /** Reuse an id to update that toast in place. */
  id?: string;
  /**
   * When `true` and updating an existing toast by `id`, keep its current stack
   * position and Undo sequence instead of promoting it to the foreground.
   */
  preserveOrder?: boolean;
  onClose?: (result: { acted: boolean }) => void;
}

export interface ResolvedToastAction {
  label: string;
  variant?: 'accent' | 'subtle';
  onClick: () => void | Promise<void>;
}

export interface ToastData {
  tone: 'neutral' | 'error';
  titleParts?: ToastTitleParts;
  actions?: readonly ResolvedToastAction[];
  persistent?: boolean;
  undo?: () => void;
  /** Order of creation, so the Undo key picks the newest. */
  sequence: number;
}

export interface ToastManagerAddInput {
  id: string;
  title: string;
  description?: string;
  timeout: number;
  priority: 'low' | 'high';
  actionProps?: { children: string; onClick: () => void };
  data: ToastData;
  onClose?: () => void;
}

export interface ToastManagerLike {
  add: (options: ToastManagerAddInput) => string;
  close: (id?: string) => void;
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (
    (typeof value === 'object' || typeof value === 'function') &&
    value !== null &&
    typeof (value as PromiseLike<unknown>).then === 'function'
  );
}

export function createToastController(backingManager: ToastManagerLike) {
  let sequence = 0;
  const activeTokens = new Map<string, symbol>();
  const activeSequences = new Map<string, number>();
  const activeOrder: string[] = [];

  function removeFromOrder(toastID: string) {
    const idx = activeOrder.indexOf(toastID);
    if (idx >= 0) activeOrder.splice(idx, 1);
  }

  function showToast({
    message,
    titleParts,
    detail,
    action,
    actions,
    duration,
    tone = 'neutral',
    priority,
    id,
    preserveOrder = false,
    onClose,
  }: ToastOptions): string {
    const toastID = id ?? 'toast-' + (sequence + 1);
    const hadActive = activeTokens.has(toastID);
    const shouldPromote = hadActive && !preserveOrder && activeOrder[0] !== toastID;
    const token = Symbol(toastID);
    const nextSequence =
      hadActive && preserveOrder ? (activeSequences.get(toastID) ?? ++sequence) : ++sequence;

    activeTokens.set(toastID, token);
    activeSequences.set(toastID, nextSequence);
    if (!hadActive || !preserveOrder) {
      removeFromOrder(toastID);
      activeOrder.unshift(toastID);
    }

    if (shouldPromote) {
      // Base UI updates an existing id in place without changing stack order,
      // which would leave a queued (`limited`) toast hidden at display:none.
      // Closing before re-adding suppresses the superseded onClose (via token)
      // and lets Base UI remove the old entry and prepend the updated toast at Slot 0.
      backingManager.close(toastID);
    }

    let acted = false;
    let inFlight = false;

    const invokeAction = (target: ToastAction, syncCloseFirst: boolean): void | Promise<void> => {
      if (inFlight) return;
      if (syncCloseFirst) {
        acted = true;
        backingManager.close(toastID);
        void target.run();
        return;
      }
      inFlight = true;
      let result: void | Promise<void>;
      try {
        result = target.run();
      } catch {
        inFlight = false;
        return;
      }
      if (isPromiseLike(result)) {
        return Promise.resolve(result).then(
          () => {
            inFlight = false;
            acted = true;
            backingManager.close(toastID);
          },
          () => {
            inFlight = false;
          },
        );
      }
      inFlight = false;
      acted = true;
      backingManager.close(toastID);
    };

    const hasMultiActions = Boolean(actions && actions.length > 0);
    const resolvedActions: readonly ResolvedToastAction[] | undefined = hasMultiActions
      ? actions!.map((entry) => ({
          label: entry.label,
          variant: entry.variant,
          onClick: () => invokeAction(entry, false),
        }))
      : undefined;

    const singleRun =
      !hasMultiActions && action
        ? () => {
            void invokeAction(action, true);
          }
        : undefined;

    let undo: (() => void) | undefined;
    if (singleRun && action && (action.undo ?? action.label === 'Undo')) {
      undo = singleRun;
    } else if (actions && resolvedActions) {
      const undoIndex = actions.findIndex((entry) => entry.undo ?? entry.label === 'Undo');
      if (undoIndex >= 0) {
        const trigger = resolvedActions[undoIndex]!;
        undo = () => {
          void trigger.onClick();
        };
      }
    }

    const hasAnyAction = Boolean(singleRun || hasMultiActions);
    const timeout = duration ?? (hasAnyAction ? TOAST_ACTION_DURATION_MS : TOAST_INFO_DURATION_MS);

    return backingManager.add({
      id: toastID,
      title: message,
      description: detail,
      timeout,
      priority: priority ?? (tone === 'error' ? 'high' : 'low'),
      actionProps: action && singleRun ? { children: action.label, onClick: singleRun } : undefined,
      data: {
        tone,
        titleParts,
        actions: resolvedActions,
        persistent: timeout === 0,
        undo,
        sequence: nextSequence,
      },
      onClose: () => {
        if (activeTokens.get(toastID) !== token) return;
        activeTokens.delete(toastID);
        activeSequences.delete(toastID);
        removeFromOrder(toastID);
        onClose?.({ acted });
      },
    });
  }

  function closeToast(id?: string) {
    backingManager.close(id);
  }

  return { showToast, closeToast };
}

export function resolveToastStackSlots(
  toasts: readonly { id: string; transitionStatus?: string; limited?: boolean }[],
  limit = TOAST_MAX_VISIBLE,
): { slotById: Map<string, number>; overflowCount: number } {
  const slotById = new Map<string, number>();
  let activeCount = 0;
  for (const toast of toasts) {
    if (toast.transitionStatus === 'ending') continue;
    if (activeCount < limit && !toast.limited) {
      slotById.set(toast.id, activeCount);
    }
    activeCount += 1;
  }
  return {
    slotById,
    overflowCount: Math.max(0, activeCount - limit),
  };
}

export function resolveLatestUndoAction(
  toasts: readonly { data?: ToastData; transitionStatus?: string }[],
): (() => void) | undefined {
  return toasts
    .filter((toast) => toast.data?.undo && toast.transitionStatus !== 'ending')
    .sort((a, b) => (b.data?.sequence ?? 0) - (a.data?.sequence ?? 0))[0]?.data?.undo;
}

const manager = Toast.createToastManager<ToastData>();
const defaultController = createToastController(manager);

export const showToast = defaultController.showToast;
export const closeToast = defaultController.closeToast;

export function ToastHost({ shortcuts }: { shortcuts: readonly ShortcutDefinition[] }) {
  return (
    <Toast.Provider toastManager={manager} limit={TOAST_MAX_VISIBLE}>
      <Toast.Portal>
        <ToastViewportShell shortcuts={shortcuts} />
      </Toast.Portal>
    </Toast.Provider>
  );
}

function ToastViewportShell({ shortcuts }: { shortcuts: readonly ShortcutDefinition[] }) {
  const viewportRef = useRef<HTMLDivElement>(null);
  const focusedToastIdRef = useRef<string | null>(null);
  const keyboardFocusSessionRef = useRef(false);

  const handleFocusCapture = useCallback((event: FocusEvent<HTMLDivElement>) => {
    const target = event.target as HTMLElement | null;
    if (!target) return;
    if (target.matches?.(':focus-visible') || target === viewportRef.current) {
      keyboardFocusSessionRef.current = true;
    }
    const toastEl = target.closest<HTMLElement>('[data-toast-id]');
    focusedToastIdRef.current = toastEl?.dataset.toastId ?? null;
  }, []);

  const handleBlurCapture = useCallback((event: FocusEvent<HTMLDivElement>) => {
    const nextTarget = event.relatedTarget as Node | null;
    // Keep refs when `relatedTarget` is null: focus may have been dropped by an
    // ending or newly-limited (`inert`/`display:none`) toast, which ToastList's
    // post-commit effect recovers. Real outside clicks clear refs on pointerdown.
    if (nextTarget && !viewportRef.current?.contains(nextTarget)) {
      focusedToastIdRef.current = null;
      keyboardFocusSessionRef.current = false;
    }
  }, []);

  useEffect(() => {
    const onPointerDown = (event: PointerEvent) => {
      const viewport = viewportRef.current;
      if (!viewport) return;
      if (!viewport.contains(event.target as Node | null)) {
        focusedToastIdRef.current = null;
        keyboardFocusSessionRef.current = false;
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'F6' || event.key === 'Tab') {
        if (viewportRef.current?.contains(document.activeElement)) {
          keyboardFocusSessionRef.current = true;
        }
      }
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, []);

  return (
    <Toast.Viewport
      ref={viewportRef}
      className="toast-viewport"
      data-testid="toast-viewport"
      onFocusCapture={handleFocusCapture}
      onBlurCapture={handleBlurCapture}
    >
      <ToastList
        shortcuts={shortcuts}
        viewportRef={viewportRef}
        focusedToastIdRef={focusedToastIdRef}
        keyboardFocusSessionRef={keyboardFocusSessionRef}
      />
    </Toast.Viewport>
  );
}

export function ToastBody({
  title,
  titleParts,
  description,
  titleNode,
  descriptionNode,
  tone,
  actions,
  singleActionNode,
  pending = false,
  onAction,
  onDismiss,
}: {
  title?: string;
  titleParts?: ToastTitleParts;
  description?: string;
  titleNode?: ReactNode;
  descriptionNode?: ReactNode;
  tone?: 'neutral' | 'error';
  actions?: readonly ResolvedToastAction[];
  singleActionNode?: ReactNode;
  pending?: boolean;
  onAction?: (action: ResolvedToastAction) => void;
  onDismiss: () => void;
}) {
  const hasActionsList = Boolean(actions && actions.length > 0);
  const renderedTitle = titleNode ?? (
    <div
      className="toast-title"
      data-truncated={titleParts ? 'true' : undefined}
      aria-label={titleParts && title ? title : undefined}
    >
      {titleParts ? (
        <>
          <span className="toast-title-affix">{titleParts.prefix}</span>
          <span className="toast-title-truncate">{titleParts.truncate}</span>
          <span className="toast-title-affix">{titleParts.suffix}</span>
        </>
      ) : (
        title
      )}
    </div>
  );
  const renderedDescription =
    descriptionNode ?? (description ? <div className="toast-detail">{description}</div> : null);

  if (hasActionsList) {
    return (
      <>
        <div className="toast-header">
          {tone === 'error' && <CircleAlert className="toast-icon" size={17} aria-hidden="true" />}
          <div className="toast-text">
            {renderedTitle}
            {renderedDescription}
          </div>
          <button
            type="button"
            className="icon-button toast-close"
            aria-label="Dismiss notice"
            disabled={pending}
            onClick={onDismiss}
          >
            <X size={15} aria-hidden="true" />
          </button>
        </div>
        <div className="toast-actions" role="group" aria-label="Notice actions">
          {actions!.map((action) => (
            <button
              key={action.label}
              type="button"
              className="toast-action"
              data-variant={action.variant}
              disabled={pending}
              onClick={() => (onAction ? onAction(action) : void action.onClick())}
            >
              {action.label}
            </button>
          ))}
        </div>
      </>
    );
  }

  return (
    <>
      {tone === 'error' && <CircleAlert className="toast-icon" size={17} aria-hidden="true" />}
      <div className="toast-text">
        {renderedTitle}
        {renderedDescription}
      </div>
      {singleActionNode}
      {/* A plain button: Base UI's Close hides itself from assistive tech. */}
      <button
        type="button"
        className="icon-button toast-close"
        aria-label="Dismiss notice"
        onClick={onDismiss}
      >
        <X size={15} aria-hidden="true" />
      </button>
    </>
  );
}

function ToastItem({
  toast,
  stackIndex,
  registerElement,
  onDismiss,
}: {
  toast: ReturnType<typeof Toast.useToastManager<ToastData>>['toasts'][number];
  stackIndex?: number;
  registerElement: (id: string, element: HTMLDivElement | null) => void;
  onDismiss: () => void;
}) {
  const [pending, setPending] = useState(false);
  const titleParts = toast.data?.titleParts;
  const actions = toast.data?.actions;
  const hasActionsList = Boolean(actions && actions.length > 0);

  const handleMultiAction = (action: ResolvedToastAction) => {
    if (pending) return;
    const result = action.onClick();
    if (isPromiseLike(result)) {
      setPending(true);
      void Promise.resolve(result).finally(() => setPending(false));
    }
  };

  const titleNode = (
    <Toast.Title
      className="toast-title"
      data-truncated={titleParts ? 'true' : undefined}
      aria-label={titleParts && typeof toast.title === 'string' ? toast.title : undefined}
    >
      {titleParts ? (
        <>
          <span className="toast-title-affix">{titleParts.prefix}</span>
          <span className="toast-title-truncate">{titleParts.truncate}</span>
          <span className="toast-title-affix">{titleParts.suffix}</span>
        </>
      ) : undefined}
    </Toast.Title>
  );
  const descriptionNode = toast.description ? <Toast.Description className="toast-detail" /> : null;

  const setRef = useCallback(
    (element: HTMLDivElement | null) => {
      registerElement(toast.id, element);
    },
    [registerElement, toast.id],
  );

  return (
    <Toast.Root
      ref={setRef}
      toast={toast}
      className="toast"
      data-toast-id={toast.id}
      data-tone={toast.data?.tone}
      data-stack-index={stackIndex !== undefined ? String(stackIndex) : undefined}
      data-structured-title={titleParts ? 'true' : undefined}
      data-multi-action={hasActionsList ? 'true' : undefined}
      data-persistent={toast.data?.persistent ? 'true' : undefined}
      data-testid="toast"
    >
      <Toast.Content
        className="toast-content"
        data-multi-action={hasActionsList ? 'true' : undefined}
      >
        <ToastBody
          titleNode={titleNode}
          descriptionNode={descriptionNode}
          tone={toast.data?.tone}
          actions={actions}
          singleActionNode={
            !hasActionsList && toast.actionProps ? (
              <Toast.Action className="toast-action" />
            ) : undefined
          }
          pending={pending}
          onAction={handleMultiAction}
          onDismiss={onDismiss}
        />
      </Toast.Content>
    </Toast.Root>
  );
}

function ToastList({
  shortcuts,
  viewportRef,
  focusedToastIdRef,
  keyboardFocusSessionRef,
}: {
  shortcuts: readonly ShortcutDefinition[];
  viewportRef: RefObject<HTMLDivElement | null>;
  focusedToastIdRef: RefObject<string | null>;
  keyboardFocusSessionRef: RefObject<boolean>;
}) {
  const { toasts } = Toast.useToastManager<ToastData>();
  const toastElementsRef = useRef(new Map<string, HTMLDivElement>());
  const registerElement = useCallback((id: string, element: HTMLDivElement | null) => {
    if (element) {
      toastElementsRef.current.set(id, element);
    } else {
      toastElementsRef.current.delete(id);
    }
  }, []);

  // Recover keyboard focus after React commits DOM changes whenever a focused
  // toast is dismissed (while a queued toast is promoting out of `inert`/hidden)
  // or pushed into overflow (`limited`) by a newly arriving toast. Without this,
  // Base UI's synchronous pre-commit focus call fails on the still-inert toast,
  // dropping focus to <body> and leaving timers frozen because blur never fires.
  useLayoutEffect(() => {
    const prevFocusedId = focusedToastIdRef.current;
    if (!prevFocusedId || !keyboardFocusSessionRef.current) return;
    const viewport = viewportRef.current;
    if (!viewport) return;

    const activeEl = document.activeElement;
    const focusedToast = toasts.find((item) => item.id === prevFocusedId);
    const unavailable =
      !focusedToast || focusedToast.transitionStatus === 'ending' || Boolean(focusedToast.limited);

    if (!unavailable) {
      if (activeEl && activeEl !== document.body && !viewport.contains(activeEl)) {
        focusedToastIdRef.current = null;
        keyboardFocusSessionRef.current = false;
      }
      return;
    }

    const prevEl = toastElementsRef.current.get(prevFocusedId);
    const focusStranded =
      !activeEl ||
      activeEl === document.body ||
      activeEl === viewport ||
      Boolean(prevEl?.contains(activeEl));

    if (!focusStranded) {
      const nextFocusedToastEl =
        activeEl instanceof HTMLElement ? activeEl.closest<HTMLElement>('[data-toast-id]') : null;
      focusedToastIdRef.current = nextFocusedToastEl?.dataset.toastId ?? null;
      return;
    }

    const visibleActive = toasts.filter(
      (item) => item.transitionStatus !== 'ending' && !item.limited,
    );
    let nextTarget = visibleActive[0];
    if (focusedToast && focusedToast.transitionStatus === 'ending') {
      const prevIndex = toasts.indexOf(focusedToast);
      const after = toasts
        .slice(prevIndex + 1)
        .find((item) => item.transitionStatus !== 'ending' && !item.limited);
      nextTarget = after ?? visibleActive[0];
    }

    if (nextTarget) {
      const nextEl = toastElementsRef.current.get(nextTarget.id);
      if (nextEl) {
        focusedToastIdRef.current = nextTarget.id;
        nextEl.focus({ preventScroll: true });
        return;
      }
    }

    focusedToastIdRef.current = null;
    keyboardFocusSessionRef.current = false;
  }, [focusedToastIdRef, keyboardFocusSessionRef, toasts, viewportRef]);

  const latestUndo = resolveLatestUndoAction(toasts);
  const { slotById, overflowCount } = resolveToastStackSlots(toasts, TOAST_MAX_VISIBLE);
  const definitions = useMemo(() => shortcuts.filter(({ id }) => id === 'shell.undo'), [shortcuts]);
  useShortcuts(() => latestUndo?.(), !latestUndo, definitions, undefined, { priority: true });
  useCtrlZ(latestUndo);
  return (
    <>
      {toasts.map((toast) => (
        <ToastItem
          key={toast.id}
          toast={toast}
          stackIndex={slotById.get(toast.id)}
          registerElement={registerElement}
          onDismiss={() => manager.close(toast.id)}
        />
      ))}
      {overflowCount > 0 ? (
        <div
          className="toast-stack-peek"
          data-testid="toast-stack-peek"
          data-overflow-count={overflowCount}
          aria-hidden="true"
        />
      ) : null}
    </>
  );
}

/**
 * Ctrl+Z (Cmd+Z on a Mac) undoes too, besides the User's own Undo key. It
 * listens only while a notice offers Undo, and never in a text field or
 * dialog, where it keeps its usual meaning.
 */
function useCtrlZ(undo: (() => void) | undefined) {
  useEffect(() => {
    if (!undo) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.repeat || event.shiftKey || event.altKey) return;
      if (!(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== 'z') return;
      if (isEditingTarget(event.composedPath()[0])) return;
      if (hasVisibleElement('.dialog[data-open], dialog[open]')) return;
      event.preventDefault();
      undo();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [undo]);
}
