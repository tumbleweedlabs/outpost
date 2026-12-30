/*
 * Thin React + TanStack Query bridge hook for the Web Calendar Event Session.
 *
 * Subscribes to the per-User vanilla Zustand session store via `useStore`,
 * feeds normalized TanStack Query reads (event details, series participation,
 * calendars, preferences settlement, and unfiltered invitation senders) into
 * the session via `syncContext`, and dispatches every emitted intent through
 * the plain TypeScript `event-session-executor`.
 */
import { useCallback, useEffect, useMemo, useRef } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useStore } from 'zustand';
import { APIError } from '../api/result';
import type { MailAccount } from '../mail/accounts-query';
import type { MailIdentity } from '../mail/identities';
import { isReceivedInvitation } from './event-guests';
import { getCalendarEvent } from './event-mutation';
import {
  getCalendarEventSessionStore,
  type CalendarEventDocument,
  type CalendarEventSessionStore,
  type CalendarMailAccount,
  type CalendarResource,
  type CalendarSenderIdentity,
  type CalendarSessionActiveState,
  type CalendarSessionCommand,
  type CalendarSessionIntent,
  type CalendarSessionReadContext,
  type DetailsReadError,
  type DetailsReadStatus,
  type PendingMutationOp,
} from './event-session';
import {
  createCalendarEventSessionExecutor,
  type CalendarEventSessionEffects,
  type CalendarEventSessionExecutorDeps,
} from './event-session-executor';
import { useInvitationSenders } from './invitation-step';

export interface ActiveSessionEventTarget {
  eventID: string;
  recurrenceID?: string;
}

/** Extracts the active event ID and optional occurrence `recurrence_id` that needs details loaded. */
export function getActiveSessionEventTarget(
  active: CalendarSessionActiveState,
): ActiveSessionEventTarget | null {
  if (active.kind === 'idle' || active.selection === 'new') return null;
  return {
    eventID: active.selection.id,
    ...(active.selection.recurrence_id ? { recurrenceID: active.selection.recurrence_id } : {}),
  };
}

/** Normalizes TanStack Query v5 details query flags into the session's `DetailsReadStatus` contract. */
export function normalizeDetailsRead(
  enabled: boolean,
  query: {
    isPending: boolean;
    isFetching: boolean;
    isError: boolean;
    error: unknown;
    data?: CalendarEventDocument;
  },
): {
  detailsStatus: DetailsReadStatus;
  detailsError: DetailsReadError | null;
  snapshot: CalendarEventDocument | null;
} {
  if (!enabled) {
    return { detailsStatus: 'idle', detailsError: null, snapshot: null };
  }
  if (query.isPending && query.isFetching) {
    return { detailsStatus: 'loading', detailsError: null, snapshot: null };
  }
  if (query.isFetching) {
    return { detailsStatus: 'refetching', detailsError: null, snapshot: query.data ?? null };
  }
  if (query.isError) {
    const detailsError: DetailsReadError =
      query.error instanceof APIError
        ? { status: query.error.status, message: query.error.message }
        : {
            message:
              query.error instanceof Error ? query.error.message : 'Could not load event details.',
          };
    return {
      detailsStatus: 'error',
      detailsError,
      snapshot: query.data ?? null,
    };
  }
  if (query.isPending) {
    return { detailsStatus: 'loading', detailsError: null, snapshot: null };
  }
  return {
    detailsStatus: query.data ? 'ready' : 'idle',
    detailsError: null,
    snapshot: query.data ?? null,
  };
}

export type NormalizedInvitationSenders = Pick<
  CalendarSessionReadContext,
  'senders' | 'sendersFailed' | 'ownEmails' | 'accounts' | 'identities'
>;

/** Normalizes unfiltered `useInvitationSenders` output for `CalendarSessionReadContext`. */
export function normalizeInvitationSenders(raw: {
  senders?: readonly MailIdentity[];
  ownEmails?: readonly string[];
  accounts?: readonly MailAccount[];
  identities?: readonly MailIdentity[];
  failed: boolean;
}): NormalizedInvitationSenders {
  return {
    senders: raw.senders?.map((sender) => ({
      id: sender.id,
      account_id: sender.account_id,
      email: sender.email,
      ...(sender.display_name ? { display_name: sender.display_name } : {}),
      ...(sender.is_primary !== undefined ? { is_primary: sender.is_primary } : {}),
    })),
    sendersFailed: raw.failed,
    ownEmails: raw.ownEmails,
    accounts: raw.accounts?.map((account) => ({
      id: account.id,
      email: account.email,
      has_smtp: account.has_smtp,
      state: account.state,
    })),
    identities: raw.identities?.map((identity) => ({
      id: identity.id,
      account_id: identity.account_id,
      email: identity.email,
      ...(identity.display_name ? { display_name: identity.display_name } : {}),
      ...(identity.is_primary !== undefined ? { is_primary: identity.is_primary } : {}),
    })),
  };
}

function areArraysEqual<T>(
  a: readonly T[] | undefined,
  b: readonly T[] | undefined,
  eq: (left: T, right: T) => boolean,
): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (!eq(a[i]!, b[i]!)) return false;
  }
  return true;
}

function areStringsEqual(a: string, b: string): boolean {
  return a === b;
}

function areCalendarsEqual(a: CalendarResource, b: CalendarResource): boolean {
  return (
    a === b ||
    (a.id === b.id &&
      a.etag === b.etag &&
      a.read_only === b.read_only &&
      a.sync_connection_id === b.sync_connection_id &&
      a.hidden === b.hidden &&
      a.name === b.name &&
      a.color === b.color)
  );
}

function areSendersEqual(a: CalendarSenderIdentity, b: CalendarSenderIdentity): boolean {
  return (
    a === b ||
    (a.id === b.id &&
      a.account_id === b.account_id &&
      a.email === b.email &&
      a.display_name === b.display_name &&
      a.is_primary === b.is_primary)
  );
}

function areAccountsEqual(a: CalendarMailAccount, b: CalendarMailAccount): boolean {
  return (
    a === b ||
    (a.id === b.id && a.email === b.email && a.has_smtp === b.has_smtp && a.state === b.state)
  );
}

function areSyncConnectionsEqual(
  a: { id: string; kind: string },
  b: { id: string; kind: string },
): boolean {
  return a === b || (a.id === b.id && a.kind === b.kind);
}

function areDetailsErrorsEqual(
  a: DetailsReadError | null | undefined,
  b: DetailsReadError | null | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.status === b.status && a.message === b.message;
}

/**
 * Structural equality comparator for `CalendarSessionReadContext`. Prevents
 * infinite render loops when upstream hooks (`useInvitationSenders`) or callers
 * (`calendars.data ?? []`, inline `visibleDays`) produce new array references
 * with identical contents on every render.
 */
export function areSessionReadContextsEqual(
  a: CalendarSessionReadContext,
  b: CalendarSessionReadContext,
): boolean {
  return (
    a === b ||
    (a.date === b.date &&
      a.today === b.today &&
      a.timezone === b.timezone &&
      a.defaultCalendarID === b.defaultCalendarID &&
      a.preferencesSettled === b.preferencesSettled &&
      a.isPhone === b.isPhone &&
      a.deepLinkEventID === b.deepLinkEventID &&
      a.deepLinkRecurrenceID === b.deepLinkRecurrenceID &&
      a.externalOverlayOpen === b.externalOverlayOpen &&
      a.detailsStatus === b.detailsStatus &&
      areDetailsErrorsEqual(a.detailsError, b.detailsError) &&
      a.snapshot === b.snapshot &&
      a.seriesParticipation === b.seriesParticipation &&
      a.sendersFailed === b.sendersFailed &&
      areArraysEqual(a.visibleDays, b.visibleDays, areStringsEqual) &&
      areArraysEqual(a.calendars, b.calendars, areCalendarsEqual) &&
      areArraysEqual(a.ownEmails, b.ownEmails, areStringsEqual) &&
      areArraysEqual(a.senders, b.senders, areSendersEqual) &&
      areArraysEqual(a.accounts, b.accounts, areAccountsEqual) &&
      areArraysEqual(a.identities, b.identities, areSendersEqual) &&
      areArraysEqual(a.syncConnections, b.syncConnections, areSyncConnectionsEqual))
  );
}

/**
 * Suppresses detail refetches while a delete/decline mutation is deleting the
 * active event on the server so an external invalidation cannot 404 underneath
 * an open decline dialog or typed note.
 */
export function isEventDetailsQueryEnabled(
  activeTarget: ActiveSessionEventTarget | null,
  pendingOp: PendingMutationOp | null,
): boolean {
  return Boolean(
    activeTarget?.eventID &&
    pendingOp?.kind !== 'declineOnDelete' &&
    !(pendingOp?.kind === 'respondToInvitation' && pendingOp.responseStatus === 'declined'),
  );
}

/** Query options for event details (`staleTime: 0` guarantees fresh reads on every event open). */
export function createEventDetailsQueryOptions(
  userID: string,
  eventID: string,
  recurrenceID?: string,
  enabled = true,
) {
  return {
    queryKey: recurrenceID
      ? (['calendar', userID, 'event', eventID, recurrenceID] as const)
      : (['calendar', userID, 'event', eventID] as const),
    enabled: Boolean(eventID) && enabled,
    staleTime: 0,
    refetchOnMount: 'always' as const,
    queryFn: ({ signal }: { signal: AbortSignal }) =>
      getCalendarEvent(eventID, signal, recurrenceID),
  };
}

/** Query options for series-level participation on recurring Received Invitations. */
export function createSeriesDetailsQueryOptions(userID: string, eventID: string, enabled: boolean) {
  return {
    queryKey: ['calendar', userID, 'event', eventID] as const,
    enabled,
    staleTime: 0,
    refetchOnMount: 'always' as const,
    queryFn: ({ signal }: { signal: AbortSignal }) => getCalendarEvent(eventID, signal),
  };
}

export interface UseCalendarEventSessionOptions {
  userID: string;
  date: string;
  today: string;
  visibleDays: readonly string[];
  timezone: string;
  calendars: readonly CalendarResource[];
  defaultCalendarID?: string;
  preferencesSettled: boolean;
  isPhone?: boolean;
  deepLinkEventID?: string | null;
  deepLinkRecurrenceID?: string | null;
  externalOverlayOpen?: boolean;
  syncConnections?: readonly { id: string; kind: string }[];
  effects?: CalendarEventSessionEffects;
  /** Optional store override for isolated tests. */
  store?: CalendarEventSessionStore;
  /** Optional executor transport overrides for isolated tests. */
  executorDeps?: Partial<CalendarEventSessionExecutorDeps>;
}

export function useCalendarEventSession({
  userID,
  date,
  today,
  visibleDays,
  timezone,
  calendars,
  defaultCalendarID,
  preferencesSettled,
  isPhone,
  deepLinkEventID,
  deepLinkRecurrenceID,
  externalOverlayOpen,
  syncConnections,
  effects,
  store: customStore,
  executorDeps,
}: UseCalendarEventSessionOptions) {
  const queryClient = useQueryClient();

  const store = useMemo(
    () =>
      customStore ??
      getCalendarEventSessionStore(userID, {
        date,
        today,
        visibleDays,
        timezone,
        calendars,
        defaultCalendarID,
        preferencesSettled,
        isPhone,
        deepLinkEventID,
        deepLinkRecurrenceID,
        externalOverlayOpen,
        syncConnections,
      }),
    // `getCalendarEventSessionStore` returns the existing per-User store after first creation.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [customStore, userID],
  );

  const session = useStore(store, (state) => state.session);

  const activeTarget = getActiveSessionEventTarget(session.active);
  const activeEventID = activeTarget?.eventID ?? '';
  const activeRecurrenceID = activeTarget?.recurrenceID;
  const detailsEnabled = isEventDetailsQueryEnabled(activeTarget, session.pendingOp);

  const detailsQuery = useQuery(
    createEventDetailsQueryOptions(userID, activeEventID, activeRecurrenceID, detailsEnabled),
  );

  // Unfiltered by organizer: the headless session resolves scope-aware organizers itself.
  const invitationSenders = useInvitationSenders(userID);

  // Stabilize sender normalization on the underlying TanStack Query references
  // (`accounts`, `identities`, `failed`) because `useInvitationSenders` builds
  // fresh `senders`/`ownEmails` arrays on every render.
  const normalizedSenders = useMemo(
    () =>
      normalizeInvitationSenders({
        senders: invitationSenders.senders,
        ownEmails: invitationSenders.ownEmails,
        accounts: invitationSenders.accounts,
        identities: invitationSenders.identities,
        failed: invitationSenders.failed,
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [invitationSenders.accounts, invitationSenders.identities, invitationSenders.failed],
  );

  const snapshotForSeries = detailsQuery.data;
  const eventIsReceived = Boolean(
    snapshotForSeries && isReceivedInvitation(snapshotForSeries, normalizedSenders.ownEmails),
  );
  const seriesDetailsQuery = useQuery(
    createSeriesDetailsQueryOptions(
      userID,
      activeEventID,
      Boolean(
        detailsEnabled && activeRecurrenceID && snapshotForSeries?.recurring && eventIsReceived,
      ),
    ),
  );
  const seriesParticipation = seriesDetailsQuery.data?.participation;

  const detailsRead = useMemo(
    () =>
      normalizeDetailsRead(Boolean(activeEventID), {
        isPending: detailsQuery.isPending,
        isFetching: detailsQuery.isFetching,
        isError: detailsQuery.isError,
        error: detailsQuery.error,
        data: detailsQuery.data,
      }),
    [
      activeEventID,
      detailsQuery.isPending,
      detailsQuery.isFetching,
      detailsQuery.isError,
      detailsQuery.error,
      detailsQuery.data,
    ],
  );

  const readContext = useMemo<CalendarSessionReadContext>(
    () => ({
      date,
      today,
      visibleDays,
      timezone,
      calendars,
      defaultCalendarID,
      preferencesSettled,
      isPhone,
      deepLinkEventID,
      deepLinkRecurrenceID,
      externalOverlayOpen,
      syncConnections,
      detailsStatus: detailsRead.detailsStatus,
      detailsError: detailsRead.detailsError,
      snapshot: detailsRead.snapshot,
      seriesParticipation,
      ...normalizedSenders,
    }),
    [
      date,
      today,
      visibleDays,
      timezone,
      calendars,
      defaultCalendarID,
      preferencesSettled,
      isPhone,
      deepLinkEventID,
      deepLinkRecurrenceID,
      externalOverlayOpen,
      syncConnections,
      detailsRead,
      seriesParticipation,
      normalizedSenders,
    ],
  );

  const mountedRef = useRef(false);
  const activeStoreRef = useRef(store);
  activeStoreRef.current = store;
  const timezoneRef = useRef(timezone);
  timezoneRef.current = timezone;
  const effectsRef = useRef(effects);
  effectsRef.current = effects;
  const executorDepsRef = useRef(executorDeps);
  executorDepsRef.current = executorDeps;
  const latestContextRef = useRef(readContext);
  latestContextRef.current = readContext;

  const executor = useMemo(() => {
    const isViewActive = () => mountedRef.current && activeStoreRef.current === store;
    return createCalendarEventSessionExecutor({
      queryClient,
      userID,
      getTimezone: () => timezoneRef.current,
      // Pending mutations ALWAYS settle into the vanilla store even if the view
      // unmounted mid-flight across a Pillar switch.
      onSettlement: (settlement) =>
        store.getState().dispatch({ type: 'settleMutation', settlement }),
      onRollbackImmediateDelete: (draft) => {
        store.getState().dispatch({ type: 'rollbackImmediateDelete', draft });
      },
      effects: {
        clearEventSearchParam: () => {
          if (isViewActive()) effectsRef.current?.clearEventSearchParam?.();
        },
        navigateToDate: (nextDate) => {
          if (isViewActive()) effectsRef.current?.navigateToDate?.(nextDate);
        },
        restoreCalendarFocus: () => {
          if (isViewActive()) effectsRef.current?.restoreCalendarFocus?.();
        },
        onSaved: (event) => {
          if (isViewActive()) effectsRef.current?.onSaved?.(event);
        },
        onResponded: (event) => {
          if (isViewActive()) effectsRef.current?.onResponded?.(event);
        },
        onEventRemoved: (eventID) => {
          if (isViewActive()) effectsRef.current?.onEventRemoved?.(eventID);
        },
        onQuickCreateStarted: (tempID) => {
          if (isViewActive()) effectsRef.current?.onQuickCreateStarted?.(tempID);
        },
        onQuickCreateCreated: (saved, tempID) => {
          if (isViewActive()) effectsRef.current?.onQuickCreateCreated?.(saved, tempID);
        },
        onQuickCreateRollback: (tempID) => {
          if (isViewActive()) effectsRef.current?.onQuickCreateRollback?.(tempID);
        },
      },
      deps: executorDepsRef.current,
    });
  }, [queryClient, userID, store]);

  const lastSyncedRef = useRef<{
    store: CalendarEventSessionStore;
    context: CalendarSessionReadContext;
  } | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    const initialContext = latestContextRef.current;
    lastSyncedRef.current = { store, context: initialContext };
    const mountIntents = store.getState().dispatch({
      type: 'mountView',
      context: initialContext,
    });
    if (mountIntents.length > 0) {
      void executor.executeIntents(mountIntents);
    }
    return () => {
      mountedRef.current = false;
      lastSyncedRef.current = null;
      const unmountIntents = store.getState().dispatch({ type: 'unmountView' });
      if (unmountIntents.length > 0) {
        void executor.executeIntents(unmountIntents);
      }
    };
  }, [store, executor]);

  useEffect(() => {
    if (
      lastSyncedRef.current?.store === store &&
      areSessionReadContextsEqual(lastSyncedRef.current.context, readContext)
    ) {
      return;
    }
    lastSyncedRef.current = { store, context: readContext };
    const intents = store.getState().dispatch({
      type: 'syncContext',
      context: readContext,
    });
    if (intents.length > 0) {
      void executor.executeIntents(intents);
    }
  }, [store, executor, readContext]);

  const dispatch = useCallback(
    (command: CalendarSessionCommand): CalendarSessionIntent[] => {
      const intents = store.getState().dispatch(command);
      if (intents.length > 0) {
        void executor.executeIntents(intents);
      }
      return intents;
    },
    [store, executor],
  );

  return {
    session,
    store,
    dispatch,
    detailsQuery,
    seriesDetailsQuery,
    invitationSenders,
  };
}
