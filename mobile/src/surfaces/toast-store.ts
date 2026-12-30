/**
 * Imperative global toast store for mobile (ADR-0038).
 *
 * Matches web's timing and lifecycle contract:
 * - 5s (`5000ms`) default for informational notices.
 * - 8s (`8000ms`) default whenever an inline action (`Undo`, `Open`) is present.
 * - `0` stays persistent until explicitly closed or replaced by `id`.
 * - Reusing an `id` updates that toast in place and resets its timer without stacking
 *   (and without firing the superseded `onClose`, matching web's Base UI toast contract).
 * - `onClose({ acted })` fires strictly once per close, reporting whether the action ran.
 * - Tracks an active `ToastHost` stack so native `<Modal>` sheets (`SwipeDismissSheet`)
 *   temporarily take over rendering active toasts above the modal window with zero duplicates.
 */

export const TOAST_DEFAULT_DURATION_MS = 5_000;
export const TOAST_ACTION_DURATION_MS = 8_000;
export const TOAST_MAX_VISIBLE = 2;

export type ToastActionTone = 'accent' | 'secondary';

export interface ToastAction {
  /** Optional stable identifier used to build predictable testIDs (`toast-action-<id>`). */
  readonly id?: string;
  readonly label: string;
  readonly run: () => void | Promise<void>;
  /** Visual emphasis when rendered in a multi-action toast (`'accent'` default, `'secondary'` for quiet choices like `Keep private`). */
  readonly tone?: ToastActionTone;
  /** Whether this action represents an Undo operation (defaults to `label === 'Undo'`). */
  readonly undo?: boolean;
  /** Optional handler invoked if `run()` throws synchronously or returns a rejected promise. */
  readonly onError?: (error: unknown) => void;
}

export interface ToastTitleParts {
  readonly prefix: string;
  /** Middle segment truncated with ellipsis while prefix, suffix, and actions stay intact. */
  readonly truncate: string;
  readonly suffix: string;
}

export type ToastTone = 'neutral' | 'error';
export type ToastPriority = 'low' | 'high';

export interface ToastCloseResult {
  readonly acted: boolean;
}

export interface ToastOptions {
  readonly message: string;
  /** Optional structured single-line title that truncates only its middle segment. */
  readonly titleParts?: ToastTitleParts;
  /** Optional quieter secondary line beneath the primary message. */
  readonly detail?: string;
  /** Optional inline action button (extends default auto-dismiss to 8s). */
  readonly action?: ToastAction;
  /** Optional multiple inline action buttons (e.g. `Accept`, `Maybe`, `Keep private`). */
  readonly actions?: readonly ToastAction[];
  /** Milliseconds before auto-dismiss; defaults to 5000 (8000 with actions); 0 keeps until closed. */
  readonly duration?: number;
  /** When `true`, keeps the toast open until explicitly dismissed or acted upon (equivalent to `duration: 0`). */
  readonly persistent?: boolean;
  readonly tone?: ToastTone;
  /** Announce immediately rather than politely. Errors default to `'high'`. */
  readonly priority?: ToastPriority;
  /**
   * Reuse an id to update an existing toast in place instead of stacking.
   * Updating in place resets the timer and replaces `onClose` without firing the
   * previous callback (matching web's in-place toast replacement contract).
   */
  readonly id?: string;
  /**
   * When `true` and updating an existing toast by `id`, keep its current stack
   * position instead of promoting it to Slot 0 (used by periodic countdown or
   * progress tickers such as Undo Send).
   */
  readonly preserveOrder?: boolean;
  /** Called once when the toast closes, reporting whether its action ran. */
  readonly onClose?: (result: ToastCloseResult) => void;
}

export interface ToastEntry {
  readonly id: string;
  readonly message: string;
  readonly titleParts?: ToastTitleParts;
  readonly detail?: string;
  readonly action?: ToastAction;
  readonly actions?: readonly ToastAction[];
  readonly duration: number;
  readonly persistent: boolean;
  /** True while an async action on a persistent multi-action toast is still running. */
  readonly actionPending: boolean;
  readonly tone: ToastTone;
  readonly priority: ToastPriority;
  readonly sequence: number;
  readonly revision: number;
  readonly closing: boolean;
  /** True when queued in overflow beyond `TOAST_MAX_VISIBLE` active toasts. */
  readonly limited: boolean;
  /** Visible carousel slot (`0` = newest foreground, `1` = secondary behind it, `-1` = closing/queued). */
  readonly stackIndex: number;
}

export interface ToastStoreSnapshot {
  readonly toasts: readonly ToastEntry[];
  readonly overflowCount: number;
  readonly activeHostId: string | null;
}

interface InternalToastRecord {
  id: string;
  message: string;
  titleParts?: ToastTitleParts;
  detail?: string;
  action?: ToastAction;
  actions?: readonly ToastAction[];
  duration: number;
  remainingMs: number;
  timerStartedAtMs: number | null;
  paused: boolean;
  tone: ToastTone;
  priority: ToastPriority;
  sequence: number;
  revision: number;
  closing: boolean;
  onClose?: (result: ToastCloseResult) => void;
  timer: ReturnType<typeof setTimeout> | null;
  closedNotified: boolean;
  actionInvoked: boolean;
  actionPending: boolean;
  announcedRevision: number;
}

interface RegisteredToastHost {
  readonly id: string;
  readonly modalOverlay: boolean;
}

type ToastStoreListener = () => void;

let records: InternalToastRecord[] = [];
let registeredHosts: RegisteredToastHost[] = [];
let snapshot: ToastStoreSnapshot = { toasts: [], overflowCount: 0, activeHostId: null };
let sequenceCounter = 0;
const listeners = new Set<ToastStoreListener>();

function computeActiveHostId(): string | null {
  for (let i = registeredHosts.length - 1; i >= 0; i -= 1) {
    if (registeredHosts[i]!.modalOverlay) {
      return registeredHosts[i]!.id;
    }
  }
  return registeredHosts.length > 0 ? registeredHosts[0]!.id : null;
}

function toPublicEntry(
  record: InternalToastRecord,
  limited: boolean,
  stackIndex: number,
): ToastEntry {
  return {
    id: record.id,
    message: record.message,
    ...(record.titleParts ? { titleParts: record.titleParts } : {}),
    ...(record.detail ? { detail: record.detail } : {}),
    ...(record.action ? { action: record.action } : {}),
    ...(record.actions && record.actions.length > 0 ? { actions: record.actions } : {}),
    duration: record.duration,
    persistent: record.duration <= 0,
    actionPending: record.actionPending,
    tone: record.tone,
    priority: record.priority,
    sequence: record.sequence,
    revision: record.revision,
    closing: record.closing,
    limited,
    stackIndex,
  };
}

function getOrderedRecords(): InternalToastRecord[] {
  return [...records].sort((a, b) => b.sequence - a.sequence);
}

function isRecordLimited(recordId: string): boolean {
  let activeIndex = 0;
  for (const item of getOrderedRecords()) {
    if (item.closing) {
      continue;
    }
    if (item.id === recordId) {
      return activeIndex >= TOAST_MAX_VISIBLE;
    }
    activeIndex += 1;
  }
  return false;
}

function emit(): void {
  const ordered = getOrderedRecords();
  let activeIndex = 0;
  const toasts = ordered.map((record) => {
    if (record.closing) {
      return toPublicEntry(record, false, -1);
    }
    const limited = activeIndex >= TOAST_MAX_VISIBLE;
    // A card pushed into overflow unmounts without receiving touchEnd/touchCancel;
    // resume its timer immediately so overflowed Undo/action toasts never stall forever.
    if (limited && record.paused && record.duration > 0) {
      record.paused = false;
      armRecordTimer(record, record.remainingMs);
    }
    const stackIndex = limited ? -1 : activeIndex;
    activeIndex += 1;
    return toPublicEntry(record, limited, stackIndex);
  });
  snapshot = {
    toasts,
    overflowCount: Math.max(0, activeIndex - TOAST_MAX_VISIBLE),
    activeHostId: computeActiveHostId(),
  };
  for (const listener of [...listeners]) {
    if (listeners.has(listener)) {
      listener();
    }
  }
}

function nextGeneratedToastId(): string {
  let candidate: string;
  do {
    sequenceCounter += 1;
    candidate = `toast-auto-${sequenceCounter}`;
  } while (records.some((item) => item.id === candidate));
  return candidate;
}

function clearRecordTimer(record: InternalToastRecord): void {
  if (record.timer !== null) {
    clearTimeout(record.timer);
    record.timer = null;
  }
  record.timerStartedAtMs = null;
}

function resolveActions(options: ToastOptions): {
  readonly action?: ToastAction;
  readonly actions?: readonly ToastAction[];
} {
  if (options.actions && options.actions.length > 0) {
    const copied = [...options.actions];
    return copied.length === 1 ? { action: copied[0], actions: copied } : { actions: copied };
  }
  if (options.action) {
    return { action: options.action };
  }
  return {};
}

function resolveDuration(options: ToastOptions, hasAnyAction: boolean): number {
  if (options.persistent === true) {
    return 0;
  }
  if (options.duration !== undefined) {
    return Number.isFinite(options.duration) && options.duration > 0 ? options.duration : 0;
  }
  return hasAnyAction ? TOAST_ACTION_DURATION_MS : TOAST_DEFAULT_DURATION_MS;
}

function armRecordTimer(record: InternalToastRecord, delayMs = record.duration): void {
  clearRecordTimer(record);
  if (record.duration <= 0 || record.paused) {
    return;
  }
  const effectiveDelay = Math.max(0, delayMs);
  record.remainingMs = effectiveDelay;
  record.timerStartedAtMs = Date.now();
  const { id, revision } = record;
  record.timer = setTimeout(() => {
    const current = records.find((item) => item.id === id);
    if (!current || current.revision !== revision || current.closing) {
      return;
    }
    current.timer = null;
    current.timerStartedAtMs = null;
    current.remainingMs = 0;
    beginCloseRecord(current, false);
  }, effectiveDelay);
}

function notifyCloseOnce(record: InternalToastRecord, acted: boolean): void {
  if (record.closedNotified) {
    return;
  }
  record.closedNotified = true;
  const cb = record.onClose;
  if (cb) {
    cb({ acted });
  }
}

function beginCloseRecord(record: InternalToastRecord, acted: boolean): void {
  clearRecordTimer(record);
  if (record.closing) {
    return;
  }
  const hiddenInOverflow = isRecordLimited(record.id);
  if (registeredHosts.length === 0 || hiddenInOverflow) {
    records = records.filter((item) => item.id !== record.id);
    emit();
    notifyCloseOnce(record, acted);
    return;
  }
  record.closing = true;
  emit();
  notifyCloseOnce(record, acted);
}

/**
 * Displays a global toast in `ToastHost`, callable from anywhere (event handlers,
 * mutation callbacks, screens, or overlays). Pass `id` to update an existing toast
 * in place and reset its auto-dismiss timer without stacking a duplicate.
 */
export function showToast(options: ToastOptions): string {
  const tone: ToastTone = options.tone ?? 'neutral';
  const priority: ToastPriority = options.priority ?? (tone === 'error' ? 'high' : 'low');
  const resolvedActions = resolveActions(options);
  const hasAnyAction = Boolean(
    resolvedActions.action || (resolvedActions.actions && resolvedActions.actions.length > 0),
  );
  const duration = resolveDuration(options, hasAnyAction);
  const explicitId = options.id?.trim();
  const id = explicitId && explicitId.length > 0 ? explicitId : nextGeneratedToastId();

  const existing = records.find((item) => item.id === id);
  if (existing) {
    clearRecordTimer(existing);
    existing.message = options.message;
    existing.titleParts = options.titleParts;
    existing.detail = options.detail;
    existing.action = resolvedActions.action;
    existing.actions = resolvedActions.actions;
    existing.duration = duration;
    existing.remainingMs = duration;
    existing.paused = false;
    existing.tone = tone;
    existing.priority = priority;
    if (!options.preserveOrder) {
      existing.sequence = ++sequenceCounter;
    }
    existing.revision += 1;
    existing.closing = false;
    existing.onClose = options.onClose;
    existing.closedNotified = false;
    existing.actionInvoked = false;
    existing.actionPending = false;
    armRecordTimer(existing, duration);
    emit();
    return existing.id;
  }

  const created: InternalToastRecord = {
    id,
    message: options.message,
    titleParts: options.titleParts,
    detail: options.detail,
    action: resolvedActions.action,
    actions: resolvedActions.actions,
    duration,
    remainingMs: duration,
    timerStartedAtMs: null,
    paused: false,
    tone,
    priority,
    sequence: ++sequenceCounter,
    revision: 1,
    closing: false,
    onClose: options.onClose,
    timer: null,
    closedNotified: false,
    actionInvoked: false,
    actionPending: false,
    announcedRevision: 0,
  };
  records = [...records, created];
  armRecordTimer(created, duration);
  emit();
  return created.id;
}

/**
 * Returns true once per `(id, revision)` so screen-reader announcements do not
 * repeat if an already-announced toast is temporarily tucked into overflow and
 * later resurfaces into the visible 2-toast carousel stack.
 */
export function consumeToastAnnouncement(id: string, revision: number): boolean {
  const target = records.find((item) => item.id === id);
  if (!target || target.closing || target.announcedRevision === revision) {
    return false;
  }
  target.announcedRevision = revision;
  return true;
}

/**
 * Closes a specific toast by `id`, or closes all active toasts when `id` is omitted.
 */
export function closeToast(id?: string): void {
  if (id === undefined) {
    // Close queued (hidden) records first so closing visible toasts cannot briefly
    // promote queued items into `closing: true` mid-sweep.
    const ordered = getOrderedRecords().filter((item) => !item.closing);
    const hidden = ordered.slice(TOAST_MAX_VISIBLE);
    const visible = ordered.slice(0, TOAST_MAX_VISIBLE);
    for (const item of [...hidden, ...visible]) {
      beginCloseRecord(item, false);
    }
    return;
  }
  const target = records.find((item) => item.id === id);
  if (!target || target.closing) {
    return;
  }
  beginCloseRecord(target, false);
}

/**
 * Pauses a toast's auto-dismiss countdown (e.g. while touched/pressed).
 */
export function pauseToastTimer(id: string): void {
  const target = records.find((item) => item.id === id);
  if (!target || target.closing || target.duration <= 0 || target.paused) {
    return;
  }
  const elapsed =
    target.timerStartedAtMs !== null ? Math.max(0, Date.now() - target.timerStartedAtMs) : 0;
  target.remainingMs = Math.max(0, target.remainingMs - elapsed);
  target.paused = true;
  clearRecordTimer(target);
}

/**
 * Resumes a previously paused toast's auto-dismiss countdown for its remaining time.
 */
export function resumeToastTimer(id: string): void {
  const target = records.find((item) => item.id === id);
  if (!target || target.closing || target.duration <= 0 || !target.paused) {
    return;
  }
  target.paused = false;
  armRecordTimer(target, target.remainingMs);
}

function handleActionError(action: ToastAction, error: unknown): void {
  if (action.onError) {
    action.onError(error);
    return;
  }
  if (typeof __DEV__ !== 'undefined' && __DEV__) {
    console.error('[ToastHost] Toast action failed:', error);
  }
}

/**
 * Invokes one of a toast's inline actions.
 *
 * - For single-action and timed toasts (including Undo), closes the toast immediately
 *   and reports `onClose({ acted: true })`.
 * - For persistent multi-action toasts (e.g. `"Restored. You'd declined this."` with
 *   `Accept` / `Maybe` / `Keep private`), keeps the toast open with buttons disabled
 *   while an async `run()` is executing, closes it on success, and re-enables the
 *   buttons on failure (still forwarding the error to `action.onError`).
 */
export function triggerToastAction(id: string, actionIndex = 0): void {
  const target = records.find((item) => item.id === id);
  if (!target || target.closing || target.actionInvoked || target.actionPending) {
    return;
  }
  const availableActions =
    target.actions && target.actions.length > 0
      ? target.actions
      : target.action
        ? [target.action]
        : [];
  const action = availableActions[actionIndex];
  if (!action) {
    return;
  }

  const isPersistentMultiAction = target.duration <= 0 && availableActions.length > 1;
  if (!isPersistentMultiAction) {
    target.actionInvoked = true;
    beginCloseRecord(target, true);
    try {
      const result = action.run();
      if (result && typeof (result as PromiseLike<unknown>).then === 'function') {
        void Promise.resolve(result).catch((error) => handleActionError(action, error));
      }
    } catch (error) {
      handleActionError(action, error);
    }
    return;
  }

  const runRevision = target.revision;
  target.actionPending = true;
  emit();

  try {
    const result = action.run();
    if (result && typeof (result as PromiseLike<unknown>).then === 'function') {
      void Promise.resolve(result).then(
        () => {
          const current = records.find((item) => item.id === id);
          if (!current || current.revision !== runRevision || current.closing) {
            return;
          }
          current.actionPending = false;
          current.actionInvoked = true;
          beginCloseRecord(current, true);
        },
        (error) => {
          const current = records.find((item) => item.id === id);
          if (current && current.revision === runRevision && !current.closing) {
            current.actionPending = false;
            emit();
          }
          handleActionError(action, error);
        },
      );
      return;
    }
    const current = records.find((item) => item.id === id);
    if (current && current.revision === runRevision && !current.closing) {
      current.actionPending = false;
      current.actionInvoked = true;
      beginCloseRecord(current, true);
    }
  } catch (error) {
    const current = records.find((item) => item.id === id);
    if (current && current.revision === runRevision && !current.closing) {
      current.actionPending = false;
      emit();
    }
    handleActionError(action, error);
  }
}

/**
 * Completes removal of a closing toast once its exit animation settles.
 * Ignores stale callbacks if the toast `id` was revived by a new `showToast({ id })`.
 */
export function finalizeToastExit(id: string, revision: number): void {
  const idx = records.findIndex(
    (item) => item.id === id && item.closing && item.revision === revision,
  );
  if (idx === -1) {
    return;
  }
  const [removed] = records.splice(idx, 1);
  if (removed) {
    clearRecordTimer(removed);
  }
  records = [...records];
  emit();
}

/**
 * Registers an active `ToastHost` mount. Native `<Modal>` sheets register with
 * `{ modalOverlay: true }` so the topmost modal temporarily renders active toasts
 * above the modal window while open, returning rendering to the root host on close.
 */
export function registerToastHost(
  hostId: string,
  options?: { readonly modalOverlay?: boolean },
): () => void {
  const prevActive = computeActiveHostId();
  const entry: RegisteredToastHost = {
    id: hostId,
    modalOverlay: options?.modalOverlay === true,
  };
  registeredHosts = [...registeredHosts.filter((h) => h.id !== hostId), entry];
  if (computeActiveHostId() !== prevActive && records.length > 0) {
    emit();
  } else {
    snapshot = {
      ...snapshot,
      activeHostId: computeActiveHostId(),
    };
  }

  return () => {
    const before = computeActiveHostId();
    registeredHosts = registeredHosts.filter((h) => h.id !== hostId);
    const prunedClosing = registeredHosts.length === 0 && records.some((item) => item.closing);
    if (prunedClosing) {
      records = records.filter((item) => !item.closing);
    }
    const after = computeActiveHostId();
    if (prunedClosing || (before !== after && records.length > 0)) {
      emit();
    } else {
      snapshot = {
        ...snapshot,
        activeHostId: after,
      };
    }
  };
}

export function getToastStoreSnapshot(): ToastStoreSnapshot {
  return snapshot;
}

export function getToastSnapshot(): readonly ToastEntry[] {
  return snapshot.toasts;
}

export function subscribeToasts(listener: ToastStoreListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * Immediately clears every toast and pending auto-dismiss timer without running
 * exit animations. Intended for deterministic test teardown.
 */
export function resetToastStore(): void {
  const hadRecords = records.length > 0;
  for (const record of records) {
    clearRecordTimer(record);
  }
  records = [];
  sequenceCounter = 0;
  if (hadRecords) {
    emit();
  }
}
