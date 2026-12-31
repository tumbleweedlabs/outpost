import { useQueryClient } from '@tanstack/react-query';
import { Clock } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import { apiClient } from '../api/client';
import { profileQuery } from '../api/queries';
import { requireData } from '../api/result';
import type { components } from '../api/schema';
import { createSharedDeviceActivityMiddleware } from '../api/shared-device-middleware';
import {
  defaultCreateBroadcastChannel,
  type BroadcastChannelFactory,
  type BroadcastChannelLike,
} from '../lib/broadcast-channel';
import { workspaceSessionHost } from '../session/host';
import type { WorkspaceSessionHost } from '../session/ports';
import { useWorkspaceSession } from '../session/react';
import './shared-device-monitor.css';

export type SharedSessionStatus = components['schemas']['CurrentSessionStatus'];

export const SHARED_SESSION_WARNING_LEAD_MS = 2 * 60 * 1000;
export const SHARED_SESSION_ACTIVITY_SYNC_INTERVAL_MS = 60 * 1000;
export const SHARED_SESSION_INTERACTIVE_WINDOW_MS = 5 * 1000;
export const SHARED_SESSION_SYNC_FAILURE_BACKOFF_MS = 15 * 1000;

export const sharedSessionChannelName = (userID: string) => `outpost:shared-session:${userID}`;

type SharedSessionChannelMessage =
  | {
      readonly type: 'shared_session.updated';
      readonly tabID: string;
      readonly session: SharedSessionStatus;
    }
  | { readonly type: 'shared_session.tab_closing'; readonly tabID: string };

export interface SharedDeviceMonitorState {
  readonly warningVisible: boolean;
  readonly remainingMs: number;
  readonly canExtend: boolean;
  readonly stayingPending: boolean;
  readonly error: string | null;
}

export type SharedDeviceSessionHost = Pick<
  WorkspaceSessionHost,
  'getTabID' | 'rotateTabID' | 'getServerClockOffsetMs' | 'observeServerDate' | 'terminateUser'
>;

export interface SharedDeviceSessionControllerOptions {
  readonly userID: string;
  readonly initialSession: SharedSessionStatus;
  readonly tabID?: string;
  readonly sessionHost?: SharedDeviceSessionHost;
  readonly warningLeadMs?: number;
  readonly activitySyncIntervalMs?: number;
  readonly interactiveWindowMs?: number;
  readonly syncFailureBackoffMs?: number;
  readonly serverClockOffsetMs?: number;
  readonly now?: () => number;
  readonly createBroadcastChannel?: BroadcastChannelFactory;
  readonly touchActivity?: (tabID: string) => Promise<SharedSessionStatus>;
  readonly checkSession?: (tabID: string) => Promise<SharedSessionStatus | null>;
  readonly sendCloseBeacon?: (tabID: string) => void;
  readonly onSessionUpdated?: (session: SharedSessionStatus) => void;
  readonly onExpired?: () => Promise<unknown> | void;
  readonly onStateChange?: (state: SharedDeviceMonitorState) => void;
  readonly windowTarget?: Pick<Window, 'addEventListener' | 'removeEventListener'> | null;
  readonly documentTarget?: Pick<
    Document,
    'addEventListener' | 'removeEventListener' | 'visibilityState'
  > | null;
}

export interface SharedDeviceSessionController {
  start(): void;
  stop(): void;
  getTabID(): string;
  getState(): SharedDeviceMonitorState;
  isRecentUserInteraction(): boolean;
  recordUserInteraction(): void;
  syncSession(next: SharedSessionStatus): void;
  staySignedIn(): Promise<void>;
  setSigningOut(signingOut: boolean): void;
}

export function formatIdleCountdown(remainingMs: number): string {
  const totalSeconds = Math.max(0, Math.ceil(remainingMs / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${String(seconds).padStart(2, '0')}`;
}

export function defaultSendCloseBeacon(tabID: string): void {
  const url = '/api/v1/auth/shared-session/closing';
  try {
    if (typeof fetch === 'function') {
      void fetch(url, {
        method: 'POST',
        credentials: 'same-origin',
        keepalive: true,
        cache: 'no-store',
        headers: { 'X-Outpost-Tab-ID': tabID },
      }).catch(() => {});
      return;
    }
  } catch {
    // Fall back to sendBeacon below.
  }
  try {
    if (typeof navigator !== 'undefined' && typeof navigator.sendBeacon === 'function') {
      navigator.sendBeacon(url);
    }
  } catch {
    // Ignore restricted environments.
  }
}

function parseDeadlines(session: SharedSessionStatus, fallbackServerNowMs: number) {
  const idleMs = Date.parse(session.idle_expires_at);
  const absMs = Date.parse(session.absolute_expires_at);
  const safeIdle = Number.isFinite(idleMs)
    ? idleMs
    : fallbackServerNowMs + Math.max(60, session.idle_timeout_seconds) * 1000;
  const safeAbs = Number.isFinite(absMs) ? absMs : safeIdle;
  const effectiveMs = Math.min(safeIdle, safeAbs);
  const canExtend = safeIdle < safeAbs - 10_000;
  return { idleMs: safeIdle, absMs: safeAbs, effectiveMs, canExtend };
}

const INTERACTION_EVENTS = ['pointerdown', 'keydown', 'input', 'touchstart', 'wheel'] as const;

function createLocalTabID(): string {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID();
    }
  } catch {
    /* ignore */
  }
  return `tab_${Math.random().toString(36).slice(2)}_${Date.now().toString(36)}`;
}

/**
 * Pure lifecycle controller for an active Shared Device Session:
 * - Tracks real interactive user activity (never SSE/background polls) and
 *   slides the server idle deadline via `POST /api/v1/auth/shared-session/activity`.
 * - Uses server clock offset (from HTTP `Date` headers) so skewed device clocks
 *   neither cause premature sign-out nor hide the 2-minute warning.
 * - Displays the quiet 2-minute idle warning modal with "Stay signed in" before sign-out.
 * - Verifies expiry via non-sliding `GET /api/v1/me` (returning `null` only on definite
 *   401/403, throwing on transient 5xx/429 errors so brief server blips never sign out
 *   active sibling tabs).
 * - Sends the `pagehide` close beacon with `X-Outpost-Tab-ID` and lets any surviving
 *   sibling tab cancel it with a non-sliding `GET /api/v1/me`.
 */
export function createSharedDeviceSessionController(
  options: SharedDeviceSessionControllerOptions,
): SharedDeviceSessionController {
  const {
    userID,
    warningLeadMs = SHARED_SESSION_WARNING_LEAD_MS,
    activitySyncIntervalMs = SHARED_SESSION_ACTIVITY_SYNC_INTERVAL_MS,
    interactiveWindowMs = SHARED_SESSION_INTERACTIVE_WINDOW_MS,
    syncFailureBackoffMs = SHARED_SESSION_SYNC_FAILURE_BACKOFF_MS,
    now = () => Date.now(),
    createBroadcastChannel = defaultCreateBroadcastChannel,
    sendCloseBeacon = defaultSendCloseBeacon,
    onSessionUpdated,
    onStateChange,
  } = options;

  const sessionHost = options.sessionHost ?? workspaceSessionHost;
  const onExpired = options.onExpired ?? (() => sessionHost.terminateUser(userID, 'auth.expired'));

  const win =
    options.windowTarget !== undefined
      ? options.windowTarget
      : typeof window !== 'undefined'
        ? window
        : null;
  const doc =
    options.documentTarget !== undefined
      ? options.documentTarget
      : typeof document !== 'undefined'
        ? document
        : null;
  const manageGlobalTabID = options.tabID === undefined;
  const fixedClockOffset = options.serverClockOffsetMs;
  const serverNow = () =>
    now() +
    (fixedClockOffset !== undefined ? fixedClockOffset : sessionHost.getServerClockOffsetMs());

  let localTabID = options.tabID ?? sessionHost.getTabID();
  const getCurrentTabID = () => (manageGlobalTabID ? sessionHost.getTabID() : localTabID);
  let session: SharedSessionStatus = options.initialSession;
  let deadlines = parseDeadlines(session, serverNow());
  let started = false;
  let stopped = false;
  let signingOut = false;
  let hidOnPageHide = false;
  let lastInteractionAt = 0;
  let lastServerSyncAt = now();
  let nextAllowedPassiveSyncAt = 0;
  let inFlightSync: Promise<void> | null = null;
  let expiryCheckInFlight = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let channel: BroadcastChannelLike | null = null;

  let state: SharedDeviceMonitorState = {
    warningVisible: false,
    remainingMs: Math.max(0, deadlines.effectiveMs - serverNow()),
    canExtend: deadlines.canExtend,
    stayingPending: false,
    error: null,
  };

  const touchActivity =
    options.touchActivity ??
    (async (currentTabID: string) => {
      const res = await apiClient.POST('/api/v1/auth/shared-session/activity', {
        headers: {
          'X-Outpost-Activity': 'interactive',
          'X-Outpost-Tab-ID': currentTabID,
        },
      });
      sessionHost.observeServerDate(res.response.headers.get('Date'), now());
      return requireData(res);
    });

  const checkSession =
    options.checkSession ??
    (async (currentTabID: string) => {
      const { data, response } = await apiClient.GET('/api/v1/me', {
        headers: {
          'X-Outpost-Activity': 'background',
          'X-Outpost-Tab-ID': currentTabID,
        },
      });
      sessionHost.observeServerDate(response.headers.get('Date'), now());
      if (response.status === 401 || response.status === 403) {
        return null;
      }
      if (!response.ok || !data?.session) {
        throw new Error(`Session check failed with status ${response.status}`);
      }
      return data.session;
    });

  const emitState = (next: SharedDeviceMonitorState) => {
    if (
      next.warningVisible === state.warningVisible &&
      next.remainingMs === state.remainingMs &&
      next.canExtend === state.canExtend &&
      next.stayingPending === state.stayingPending &&
      next.error === state.error
    ) {
      return;
    }
    state = next;
    onStateChange?.(state);
  };

  const postChannel = (msg: SharedSessionChannelMessage) => {
    if (!channel) return;
    try {
      channel.postMessage(msg);
    } catch {
      /* ignore */
    }
  };

  const clearTimer = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const applySessionUpdate = (nextSession: SharedSessionStatus, broadcast: boolean) => {
    session = nextSession;
    deadlines = parseDeadlines(nextSession, serverNow());
    lastServerSyncAt = now();
    nextAllowedPassiveSyncAt = 0;
    onSessionUpdated?.(nextSession);
    if (broadcast) {
      postChannel({
        type: 'shared_session.updated',
        tabID: getCurrentTabID(),
        session: nextSession,
      });
    }
    evaluateAndSchedule();
  };

  const triggerExpired = async () => {
    if (stopped || signingOut) return;
    signingOut = true;
    clearTimer();
    await onExpired();
  };

  const verifyExpiryAndSignOut = async () => {
    if (stopped || signingOut || expiryCheckInFlight) return;
    expiryCheckInFlight = true;
    try {
      const latest = await checkSession(getCurrentTabID());
      if (stopped || signingOut) return;
      if (latest) {
        const parsed = parseDeadlines(latest, serverNow());
        if (parsed.effectiveMs > serverNow() + 2_000) {
          applySessionUpdate(latest, false);
          return;
        }
      }
      await triggerExpired();
    } catch {
      // If offline/unreachable right at expiry, fail closed on a shared device.
      await triggerExpired();
    } finally {
      expiryCheckInFlight = false;
    }
  };

  const evaluateAndSchedule = () => {
    clearTimer();
    if (stopped || signingOut) return;

    const currentServerNow = serverNow();
    const remainingMs = Math.max(0, deadlines.effectiveMs - currentServerNow);

    if (remainingMs <= 0) {
      emitState({
        ...state,
        warningVisible: true,
        remainingMs: 0,
        canExtend: deadlines.canExtend,
      });
      void verifyExpiryAndSignOut();
      return;
    }

    const warningVisible = remainingMs <= warningLeadMs;
    emitState({
      ...state,
      warningVisible,
      remainingMs,
      canExtend: deadlines.canExtend,
      ...(warningVisible ? {} : { error: null }),
    });

    if (warningVisible) {
      const nextTick = Math.min(1000, Math.max(50, remainingMs % 1000 || 1000));
      timer = setTimeout(evaluateAndSchedule, nextTick);
    } else {
      const untilWarning = Math.max(50, remainingMs - warningLeadMs);
      timer = setTimeout(evaluateAndSchedule, untilWarning);
    }
  };

  const syncActivityNow = (fromStayButton: boolean): Promise<void> => {
    if (stopped || signingOut) return Promise.resolve();
    if (inFlightSync) {
      if (!fromStayButton) return inFlightSync;
      return inFlightSync.then(() => {
        if (!stopped && !signingOut && state.warningVisible) {
          return syncActivityNow(true);
        }
      });
    }
    if (fromStayButton) {
      emitState({ ...state, stayingPending: true, error: null });
    }
    let run: Promise<void> | null = null;
    run = (async () => {
      try {
        const updated = await touchActivity(getCurrentTabID());
        if (stopped || signingOut) return;
        state = { ...state, stayingPending: false, error: null };
        applySessionUpdate(updated, true);
      } catch {
        if (stopped || signingOut) return;
        nextAllowedPassiveSyncAt = now() + syncFailureBackoffMs;
        if (fromStayButton) {
          emitState({
            ...state,
            stayingPending: false,
            error: 'Could not extend your session. Try again or sign out.',
          });
        }
      } finally {
        if (inFlightSync === run) inFlightSync = null;
      }
    })();
    inFlightSync = run;
    return run;
  };

  const recordUserInteraction = () => {
    if (stopped || signingOut) return;
    const currentNow = now();
    lastInteractionAt = currentNow;
    // Once the 2-minute idle warning modal is open, require an explicit "Stay signed in"
    // click so accidental pointer bumps never silently dismiss the shared-device warning.
    if (state.warningVisible) return;
    if (currentNow < nextAllowedPassiveSyncAt) return;
    const remainingMs = deadlines.effectiveMs - serverNow();
    const sinceLastSync = currentNow - lastServerSyncAt;
    if (
      sinceLastSync >= activitySyncIntervalMs ||
      (remainingMs <= warningLeadMs + 30_000 && sinceLastSync >= 5_000)
    ) {
      void syncActivityNow(false);
    }
  };

  const onChannelMessage = (raw: unknown) => {
    if (stopped || signingOut || typeof raw !== 'object' || raw === null) return;
    const msg = raw as SharedSessionChannelMessage;
    const currentTabID = getCurrentTabID();
    if (msg.tabID === currentTabID) return;
    if (msg.type === 'shared_session.updated' && msg.session) {
      const incoming = parseDeadlines(msg.session, serverNow());
      if (incoming.effectiveMs > deadlines.effectiveMs) {
        applySessionUpdate(msg.session, false);
      }
      return;
    }
    if (msg.type === 'shared_session.tab_closing') {
      // A sibling tab just sent a closing beacon; cancel the 15-second server
      // grace timer with a non-sliding GET /api/v1/me so this live tab stays signed in.
      // Transient 5xx/429 errors throw and are ignored here so brief blips never sign out.
      void checkSession(currentTabID)
        .then((latest) => {
          if (stopped || signingOut) return;
          if (latest === null) {
            void triggerExpired();
          } else {
            const incoming = parseDeadlines(latest, serverNow());
            if (incoming.effectiveMs !== deadlines.effectiveMs) {
              applySessionUpdate(latest, false);
            }
          }
        })
        .catch(() => {});
    }
  };

  const onPageHide = () => {
    if (stopped || signingOut) return;
    hidOnPageHide = true;
    const currentTabID = getCurrentTabID();
    sendCloseBeacon(currentTabID);
    postChannel({ type: 'shared_session.tab_closing', tabID: currentTabID });
  };

  const onPageShow = (event?: { persisted?: boolean }) => {
    if (stopped || signingOut) return;
    if (event?.persisted || hidOnPageHide) {
      hidOnPageHide = false;
      // Rotate tabID so our cancel request is never treated as sameClosingTab by the server.
      const nextTabID = manageGlobalTabID ? sessionHost.rotateTabID() : createLocalTabID();
      localTabID = nextTabID;
      void checkSession(nextTabID)
        .then((latest) => {
          if (stopped || signingOut) return;
          if (latest === null) {
            void triggerExpired();
          } else {
            applySessionUpdate(latest, false);
          }
        })
        .catch(() => {});
    }
  };

  const onVisibilityChange = () => {
    if (stopped || signingOut) return;
    if (doc?.visibilityState === 'visible') {
      evaluateAndSchedule();
    }
  };

  return {
    start() {
      if (started || stopped) return;
      started = true;
      channel = createBroadcastChannel(sharedSessionChannelName(userID));
      if (channel) {
        channel.onmessage = (event) => onChannelMessage(event.data);
      }
      for (const ev of INTERACTION_EVENTS) {
        win?.addEventListener(ev, recordUserInteraction, { capture: true, passive: true });
      }
      win?.addEventListener('pagehide', onPageHide);
      win?.addEventListener('pageshow', onPageShow);
      doc?.addEventListener('visibilitychange', onVisibilityChange);
      evaluateAndSchedule();
    },
    stop() {
      if (stopped) return;
      stopped = true;
      clearTimer();
      for (const ev of INTERACTION_EVENTS) {
        win?.removeEventListener(ev, recordUserInteraction, { capture: true });
      }
      win?.removeEventListener('pagehide', onPageHide);
      win?.removeEventListener('pageshow', onPageShow);
      doc?.removeEventListener('visibilitychange', onVisibilityChange);
      if (channel) {
        channel.onmessage = null;
        try {
          channel.close();
        } catch {
          /* ignore */
        }
        channel = null;
      }
    },
    getTabID: () => getCurrentTabID(),
    getState: () => state,
    isRecentUserInteraction: () =>
      lastInteractionAt > 0 && now() - lastInteractionAt <= interactiveWindowMs,
    recordUserInteraction,
    syncSession(next: SharedSessionStatus) {
      if (stopped || signingOut) return;
      if (
        next.idle_expires_at === session.idle_expires_at &&
        next.absolute_expires_at === session.absolute_expires_at &&
        next.idle_timeout_seconds === session.idle_timeout_seconds
      ) {
        return;
      }
      session = next;
      deadlines = parseDeadlines(next, serverNow());
      evaluateAndSchedule();
    },
    async staySignedIn() {
      await syncActivityNow(true);
    },
    setSigningOut(next: boolean) {
      if (stopped || signingOut === next) return;
      signingOut = next;
      if (next) {
        clearTimer();
      } else {
        evaluateAndSchedule();
      }
    },
  };
}

export interface SharedDeviceMonitorProps {
  readonly userID: string;
  readonly session: SharedSessionStatus;
  readonly signingOut: boolean;
  readonly onSignOutNow: () => void;
  readonly onExpired?: () => Promise<unknown> | void;
}

/**
 * Lazy-loaded Shared Device Session monitor & quiet 2-minute idle warning modal.
 * Uses native `<dialog>.showModal()` so the warning always opens in the top layer
 * above any other open modal dialog and remains reachable via keyboard and pointer.
 * Mounted inside `WorkspaceChrome` ONLY when `user.session?.shared_device` is true.
 */
export function SharedDeviceMonitor({
  userID,
  session,
  signingOut,
  onSignOutNow,
  onExpired,
}: SharedDeviceMonitorProps) {
  const queryClient = useQueryClient();
  const workspaceSession = useWorkspaceSession();
  const workspaceSessionRef = useRef(workspaceSession);
  workspaceSessionRef.current = workspaceSession;
  const titleId = useId();
  const descId = useId();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const controllerRef = useRef<SharedDeviceSessionController | null>(null);
  const onExpiredRef = useRef(onExpired);
  onExpiredRef.current = onExpired;
  const sessionRef = useRef(session);
  sessionRef.current = session;

  const [monitorState, setMonitorState] = useState<SharedDeviceMonitorState>(() => {
    const serverNowMs = Date.now() + workspaceSessionHost.getServerClockOffsetMs();
    const parsed = parseDeadlines(session, serverNowMs);
    return {
      warningVisible: false,
      remainingMs: Math.max(0, parsed.effectiveMs - serverNowMs),
      canExtend: parsed.canExtend,
      stayingPending: false,
      error: null,
    };
  });

  useEffect(() => {
    const controller = createSharedDeviceSessionController({
      userID,
      initialSession: sessionRef.current,
      onSessionUpdated: (updated) => {
        queryClient.setQueryData(profileQuery.queryKey, (prev) =>
          prev && prev.id === userID ? { ...prev, session: updated } : prev,
        );
      },
      onExpired: async () => {
        try {
          await apiClient.POST('/api/v1/auth/logout', { redirect: 'manual' });
        } catch {
          // Session may already be expired (401).
        }
        if (onExpiredRef.current) {
          await onExpiredRef.current();
          return;
        }
        const activeSession = workspaceSessionRef.current;
        if (activeSession && activeSession.userID === userID) {
          await activeSession.terminate('auth.expired');
        } else {
          await workspaceSessionHost.terminateUser(userID, 'auth.expired');
        }
      },
      onStateChange: setMonitorState,
    });
    controllerRef.current = controller;
    const activityMiddleware = createSharedDeviceActivityMiddleware({
      getContext: () => ({
        userID,
        getTabID: () => controller.getTabID(),
        isRecentUserInteraction: () => controller.isRecentUserInteraction(),
      }),
    });
    apiClient.use(activityMiddleware);
    controller.start();
    if (typeof document !== 'undefined') {
      document.documentElement.dataset.sharedDeviceMonitor = 'ready';
    }
    return () => {
      if (typeof document !== 'undefined') {
        delete document.documentElement.dataset.sharedDeviceMonitor;
      }
      apiClient.eject(activityMiddleware);
      controller.stop();
      controllerRef.current = null;
    };
  }, [queryClient, session.id, userID]);

  useEffect(() => {
    controllerRef.current?.syncSession(session);
  }, [session]);

  useEffect(() => {
    controllerRef.current?.setSigningOut(signingOut);
  }, [signingOut]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (monitorState.warningVisible) {
      if (!dialog.open) {
        if (typeof dialog.showModal === 'function') {
          dialog.showModal();
        } else {
          dialog.setAttribute('open', '');
        }
      }
    } else if (dialog.open) {
      if (typeof dialog.close === 'function') {
        dialog.close();
        dialog.returnValue = '';
      } else {
        dialog.removeAttribute('open');
      }
    }
  }, [monitorState.warningVisible]);

  if (!monitorState.warningVisible) return null;

  const countdown = formatIdleCountdown(monitorState.remainingMs);

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby={titleId}
      aria-describedby={descId}
      className="shared-device-warning"
      data-testid="shared-device-idle-warning"
      onCancel={(event) => {
        // Keep the shared-device warning open until the user chooses Stay signed in or Sign out now.
        event.preventDefault();
      }}
    >
      <div className="shared-device-warning-header">
        <span className="shared-device-warning-icon" aria-hidden="true">
          <Clock size={16} />
        </span>
        <div className="shared-device-warning-copy">
          <h1 id={titleId} className="shared-device-warning-title">
            {monitorState.canExtend ? 'Still there?' : 'Shared device session ending soon'}
          </h1>
          <p id={descId} className="shared-device-warning-body">
            {monitorState.canExtend
              ? 'You’ll be signed out automatically due to inactivity on this shared device.'
              : 'This shared device session is reaching its 8-hour limit.'}
          </p>
          <p className="shared-device-warning-timer-line">
            Signing out in{' '}
            <span className="shared-device-warning-countdown" data-testid="shared-device-countdown">
              {countdown}
            </span>
          </p>
        </div>
      </div>
      {monitorState.error && (
        <p
          role="alert"
          className="shared-device-warning-error"
          data-testid="shared-device-warning-error"
        >
          {monitorState.error}
        </p>
      )}
      <div className="shared-device-warning-actions">
        <button
          type="button"
          className="secondary-button"
          data-testid="shared-device-sign-out-now"
          autoFocus={!monitorState.canExtend}
          disabled={monitorState.stayingPending || signingOut}
          onClick={onSignOutNow}
        >
          Sign out now
        </button>
        {monitorState.canExtend && (
          <button
            type="button"
            className="primary-button"
            data-testid="shared-device-stay-signed-in"
            autoFocus
            disabled={monitorState.stayingPending || signingOut}
            onClick={() => void controllerRef.current?.staySignedIn()}
          >
            {monitorState.stayingPending ? 'Extending…' : 'Stay signed in'}
          </button>
        )}
      </div>
    </dialog>
  );
}
