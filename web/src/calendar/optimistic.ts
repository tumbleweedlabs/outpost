import { mutationOptions, type QueryClient, type QueryKey } from '@tanstack/react-query';
import { apiClient } from '../api/client';
import { newIdempotencyKey } from '../api/idempotency';
import { APIError, checkResponse, requireData } from '../api/result';
import type { components, operations } from '../api/schema';
import { getActiveUserCacheStore, isSyncLeaderForUser } from '../cache/active-store';
import {
  calendarOccurrenceOverlapsRange,
  type CalendarOccurrencesResult,
} from '../cache/calendar-range';
import { showToast, type ToastOptions } from '../components/ui/toast';
import { wallTime } from '../lib/clock-time';
import { addDays, createCalendarClock, type CalendarEvent } from './dates';
import { isReceivedInvitation, isSoloCalendarEvent } from './event-guests';
import { changeEventTiming, getCalendarEvent, patchCalendarEvent } from './event-mutation';
import type { GridTimeChange } from './shared-rules';

type EventDocument = components['schemas']['CalendarEventDocument'];
type EditCalendarEventBody = components['schemas']['EditCalendarEventRequest'];
type CreateCalendarEventBody =
  operations['createCalendarEvent']['requestBody']['content']['application/json'];

export const OPTIMISTIC_EVENT_ID_PREFIX = 'optimistic-event-';

export function isOptimisticCalendarEventID(id: string | undefined | null): boolean {
  return typeof id === 'string' && id.startsWith(OPTIMISTIC_EVENT_ID_PREFIX);
}

const HOUR_MS = 3_600_000;
const DST_ERROR =
  'That time is skipped or repeats because of a clock change. Choose another time or use the event editor.';

function wallValue(value: string): number {
  return new Date(`${value}Z`).getTime();
}

function toWall(ms: number): string {
  return new Date(ms).toISOString().slice(0, 19);
}

function toRFC3339UTC(ms: number): string {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function wallInstant(wall: string, clock: ReturnType<typeof createCalendarClock>): number {
  const value = wallValue(wall);
  const offsets = new Set(
    [-36, 0, 36].map((hour) => {
      const nearby = value + hour * HOUR_MS;
      return wallValue(clock.wallClock(new Date(nearby))) - nearby;
    }),
  );
  const instants = [...offsets]
    .map((offset) => value - offset)
    .filter((instant) => clock.wallClock(new Date(instant)) === wall);
  if (instants.length !== 1) throw new Error(DST_ERROR);
  return instants[0]!;
}

/**
 * Returns true ONLY when dragging/resizing this event on the TimeGrid is eligible
 * for an instant optimistic update (non-recurring solo Event with no external guests
 * and not a received invitation). Recurring events, events with attendees, and
 * invitations remain strictly server-confirmed.
 */
export function canOptimisticallyChangeGridTime(
  event: Pick<
    CalendarEvent,
    'id' | 'recurring' | 'has_guests' | 'participation' | 'start_zone' | 'end_zone' | 'etag'
  >,
  cachedDocument?: EventDocument,
  extraSelfEmails?: readonly string[],
): boolean {
  if (isOptimisticCalendarEventID(event.id)) return false;
  if (event.recurring) return false;
  if (event.start_zone || event.end_zone) return false;
  if (event.has_guests === true) return false;

  if (cachedDocument && cachedDocument.etag === event.etag) {
    return isSoloCalendarEvent(cachedDocument, extraSelfEmails);
  }
  // Without a matching full EventDocument, unknown guest status (`has_guests === undefined`,
  // e.g. pre-upgrade cached occurrences) or any non-empty participation must not run
  // optimistically -> route through pre-flight / server-confirmed path.
  if (event.has_guests !== false) return false;
  if (event.participation) return false;
  return true;
}

export type GridTimeChangeRoute = 'ignore' | 'session' | 'optimistic' | 'direct';

export interface ResolveGridTimeChangeRouteParams {
  event: Pick<
    CalendarEvent,
    | 'id'
    | 'calendar_id'
    | 'recurring'
    | 'has_guests'
    | 'participation'
    | 'start_zone'
    | 'end_zone'
    | 'etag'
  >;
  calendar?: { id: string; read_only?: boolean; sync_connection_id?: string | null };
  cachedDocument?: EventDocument;
  ownEmails?: readonly string[];
  sendersFailed?: boolean;
  pageBusy: boolean;
  sessionActiveKind: string;
  replacePromptOpen: boolean;
  calendarFormOpen: boolean;
  taskOverlayOpen: boolean;
}

/**
 * Classifies how a Calendar TimeGrid drag or resize should execute:
 * - `'ignore'`: blocked by busy state, an open session/task/calendar overlay, read-only calendar, or optimistic ID.
 * - `'session'`: recurring drags (`editScope`) and local non-recurring guest / unknown-guest drags (`gridTimeChangePending`).
 * - `'optimistic'`: known guest-free solo events eligible for instant optimistic updates.
 * - `'direct'`: zero-dialog server-confirmed drags (synced non-recurring events, known Received Invitations with settled `ownEmails`, and guest-free unprojected events).
 */
export function resolveGridTimeChangeRoute({
  event,
  calendar,
  cachedDocument,
  ownEmails,
  sendersFailed = false,
  pageBusy,
  sessionActiveKind,
  replacePromptOpen,
  calendarFormOpen,
  taskOverlayOpen,
}: ResolveGridTimeChangeRouteParams): GridTimeChangeRoute {
  if (
    pageBusy ||
    sessionActiveKind !== 'idle' ||
    replacePromptOpen ||
    calendarFormOpen ||
    taskOverlayOpen ||
    isOptimisticCalendarEventID(event.id) ||
    !calendar ||
    calendar.read_only
  ) {
    return 'ignore';
  }
  if (event.recurring) return 'session';
  if (canOptimisticallyChangeGridTime(event, cachedDocument)) return 'optimistic';

  const providerSynced = Boolean(calendar.sync_connection_id);
  const matchingCachedDoc =
    cachedDocument && cachedDocument.etag === event.etag ? cachedDocument : undefined;
  const knownReceivedInvitation = Boolean(
    matchingCachedDoc &&
    ownEmails !== undefined &&
    !sendersFailed &&
    isReceivedInvitation(matchingCachedDoc, ownEmails),
  );
  if (!providerSynced && !knownReceivedInvitation && event.has_guests !== false) {
    return 'session';
  }
  return 'direct';
}

/**
 * Computes optimistic `start` and `end` strings for a solo Event time-grid drag
 * or resize directly from the cached occurrence (without blocking on GET).
 */
export function computeOptimisticGridTimes(
  event: Pick<CalendarEvent, 'start' | 'end'>,
  timeChange: GridTimeChange,
  viewZone: string,
): { start: string; end: string } {
  const zoned = event.start.endsWith('Z');
  if (zoned) {
    const clock = createCalendarClock(viewZone);
    const startMs = Date.parse(event.start);
    const endMs = Date.parse(event.end || event.start);
    const durationMs = Math.max(0, endMs - startMs);
    if (timeChange.kind === 'resize') {
      const nextEndMs = wallInstant(timeChange.end, clock);
      if (nextEndMs <= startMs) throw new Error('The end must be after the start.');
      return { start: event.start, end: toRFC3339UTC(nextEndMs) };
    }
    const nextStartMs = wallInstant(timeChange.start, clock);
    return {
      start: toRFC3339UTC(nextStartMs),
      end: toRFC3339UTC(nextStartMs + durationMs),
    };
  }

  const startMs = wallValue(event.start);
  const endMs = wallValue(event.end || event.start);
  const durationMs = Math.max(0, endMs - startMs);
  if (timeChange.kind === 'resize') {
    const nextEndMs = wallValue(timeChange.end);
    if (nextEndMs <= startMs) throw new Error('The end must be after the start.');
    return { start: event.start, end: timeChange.end };
  }
  const nextStartMs = wallValue(timeChange.start);
  return {
    start: timeChange.start,
    end: toWall(nextStartMs + durationMs),
  };
}

function computeOptimisticDraftOccurrenceTimes(
  draft: { day: string; start: number; end: number; allDay: boolean },
  viewZone: string,
): { start: string; end: string } {
  if (draft.allDay) {
    return { start: draft.day, end: addDays(draft.day, 1) };
  }
  const startWall = wallTime(draft.day, draft.start);
  const endWall = wallTime(draft.day, draft.end);
  try {
    const clock = createCalendarClock(viewZone);
    return {
      start: toRFC3339UTC(wallInstant(startWall, clock)),
      end: toRFC3339UTC(wallInstant(endWall, clock)),
    };
  } catch {
    return { start: startWall, end: endWall };
  }
}

export function documentToCalendarEvent(doc: EventDocument): CalendarEvent {
  return {
    id: doc.id,
    calendar_id: doc.calendar_id,
    summary: doc.summary,
    start: doc.start,
    end: doc.end,
    editable_start: doc.editable_start,
    recurring: doc.recurring,
    has_guests: doc.has_guests ?? false,
    ...(doc.participation ? { participation: doc.participation } : {}),
    ...(doc.start_zone ? { start_zone: doc.start_zone } : {}),
    ...(doc.end_zone ? { end_zone: doc.end_zone } : {}),
    etag: doc.etag,
  };
}

function eventRecordID(occ: Pick<CalendarEvent, 'id' | 'start' | 'recurrence_id'>): string {
  return occ.recurrence_id ? `${occ.id}:${occ.recurrence_id}` : `${occ.id}:${occ.start}`;
}

function syncEventRecordToIDB(
  userID: string,
  nextEvent: CalendarEvent,
  prevEvent?: Pick<CalendarEvent, 'id' | 'start' | 'recurrence_id'>,
): void {
  if (isOptimisticCalendarEventID(nextEvent.id)) return;
  const store = getActiveUserCacheStore();
  if (!store || store.userID !== userID || store.isDisabled() || !isSyncLeaderForUser(userID))
    return;
  const gen = store.getGeneration();
  const nextKey = eventRecordID(nextEvent);
  if (prevEvent && !isOptimisticCalendarEventID(prevEvent.id)) {
    const prevKey = eventRecordID(prevEvent);
    if (prevKey !== nextKey) {
      void store.deleteRecord('calendar', 'event', prevKey, gen).catch(() => undefined);
    }
  }
  void store
    .putRecord(
      {
        app: 'calendar',
        entityType: 'event',
        id: nextKey,
        tier: 'core_metadata',
        data: nextEvent,
        searchText: nextEvent.summary,
      },
      gen,
    )
    .catch(() => undefined);
}

interface CapturedOccurrenceSlice {
  readonly queryKey: QueryKey;
  readonly event: CalendarEvent;
  readonly index: number;
}

interface EventBaseline {
  readonly slices: CapturedOccurrenceSlice[];
  readonly doc?: EventDocument;
  readonly event: CalendarEvent;
  overlapped: boolean;
}

interface CalendarLedger {
  nextSeq: number;
  latestSeqByID: Map<string, number>;
  inFlightByID: Map<string, number>;
  baselineByID: Map<string, EventBaseline>;
  totalInFlight: number;
  pendingInvalidate: boolean;
  eventChains: Map<string, Promise<EventDocument | undefined>>;
}

const calendarLedgers = new WeakMap<QueryClient, Map<string, CalendarLedger>>();

function getCalendarLedger(queryClient: QueryClient, userID: string): CalendarLedger {
  let byUser = calendarLedgers.get(queryClient);
  if (!byUser) {
    byUser = new Map();
    calendarLedgers.set(queryClient, byUser);
  }
  let ledger = byUser.get(userID);
  if (!ledger) {
    ledger = {
      nextSeq: 0,
      latestSeqByID: new Map(),
      inFlightByID: new Map(),
      baselineByID: new Map(),
      totalInFlight: 0,
      pendingInvalidate: false,
      eventChains: new Map(),
    };
    byUser.set(userID, ledger);
  }
  return ledger;
}

function beginCalendarOptimisticSession(queryClient: QueryClient, userID: string, eventID: string) {
  void queryClient.cancelQueries({ queryKey: ['calendar', userID, 'occurrences'] });
  const ledger = getCalendarLedger(queryClient, userID);
  const seq = ++ledger.nextSeq;
  ledger.totalInFlight += 1;
  ledger.latestSeqByID.set(eventID, seq);
  ledger.inFlightByID.set(eventID, (ledger.inFlightByID.get(eventID) ?? 0) + 1);
  let finished = false;
  return {
    seq,
    ledger,
    isLatest: () => ledger.latestSeqByID.get(eventID) === seq,
    finish: (shouldInvalidate: boolean) => {
      if (finished) return;
      finished = true;
      ledger.totalInFlight = Math.max(0, ledger.totalInFlight - 1);
      const nextCount = (ledger.inFlightByID.get(eventID) ?? 1) - 1;
      if (nextCount <= 0) {
        ledger.inFlightByID.delete(eventID);
        ledger.latestSeqByID.delete(eventID);
        ledger.baselineByID.delete(eventID);
      } else {
        ledger.inFlightByID.set(eventID, nextCount);
      }
      if (shouldInvalidate) ledger.pendingInvalidate = true;
      if (ledger.totalInFlight === 0 && ledger.pendingInvalidate) {
        ledger.pendingInvalidate = false;
        void queryClient.invalidateQueries({ queryKey: ['calendar', userID] });
      }
    },
  };
}

function captureEventInOccurrences(
  queryClient: QueryClient,
  userID: string,
  eventID: string,
): { slices: CapturedOccurrenceSlice[]; doc?: EventDocument } {
  const slices: CapturedOccurrenceSlice[] = [];
  for (const [queryKey, data] of queryClient.getQueriesData<CalendarOccurrencesResult>({
    queryKey: ['calendar', userID, 'occurrences'],
  })) {
    if (!data || !Array.isArray(data.items)) continue;
    const index = data.items.findIndex((item) => item.id === eventID && !item.recurrence_id);
    if (index >= 0) {
      slices.push({ queryKey, event: data.items[index]!, index });
    }
  }
  const doc = queryClient.getQueryData<EventDocument>(['calendar', userID, 'event', eventID]);
  return { slices, doc };
}

function upsertOccurrenceAcrossCaches(
  queryClient: QueryClient,
  userID: string,
  nextEvent: CalendarEvent,
  matchID: string = nextEvent.id,
): void {
  for (const [queryKey, data] of queryClient.getQueriesData<CalendarOccurrencesResult>({
    queryKey: ['calendar', userID, 'occurrences'],
  })) {
    if (!data || !Array.isArray(data.items)) continue;
    const rangeStart = typeof queryKey[3] === 'string' ? queryKey[3] : '';
    const rangeEnd = typeof queryKey[4] === 'string' ? queryKey[4] : '';
    const tz = typeof queryKey[5] === 'string' ? queryKey[5] : 'UTC';
    const overlaps =
      !rangeStart || !rangeEnd
        ? true
        : calendarOccurrenceOverlapsRange(nextEvent, rangeStart, rangeEnd, tz);

    // Deduplicate when replacing tempID -> saved.id if SSE/refetch already added saved.id (L2).
    const matchIdx = data.items.findIndex((item) => item.id === matchID && !item.recurrence_id);
    const realIdx =
      matchID !== nextEvent.id
        ? data.items.findIndex((item) => item.id === nextEvent.id && !item.recurrence_id)
        : -1;

    if (overlaps) {
      if (realIdx >= 0) {
        const nextItems = data.items
          .map((item, idx) => (idx === realIdx ? nextEvent : item))
          .filter((_, idx) => idx !== matchIdx);
        queryClient.setQueryData<CalendarOccurrencesResult>(queryKey, {
          ...data,
          items: nextItems,
        });
      } else if (matchIdx >= 0) {
        const nextItems = [...data.items];
        nextItems[matchIdx] = nextEvent;
        queryClient.setQueryData<CalendarOccurrencesResult>(queryKey, {
          ...data,
          items: nextItems,
        });
      } else {
        queryClient.setQueryData<CalendarOccurrencesResult>(queryKey, {
          ...data,
          items: [...data.items, nextEvent],
        });
      }
    } else if (matchIdx >= 0 || realIdx >= 0) {
      const nextItems = data.items.filter((_, idx) => idx !== matchIdx && idx !== realIdx);
      queryClient.setQueryData<CalendarOccurrencesResult>(queryKey, { ...data, items: nextItems });
    }
  }
}

function removeOccurrenceAcrossCaches(
  queryClient: QueryClient,
  userID: string,
  eventID: string,
): void {
  for (const [queryKey, data] of queryClient.getQueriesData<CalendarOccurrencesResult>({
    queryKey: ['calendar', userID, 'occurrences'],
  })) {
    if (!data || !Array.isArray(data.items)) continue;
    if (!data.items.some((item) => item.id === eventID)) continue;
    queryClient.setQueryData<CalendarOccurrencesResult>(queryKey, {
      ...data,
      items: data.items.filter((item) => item.id !== eventID),
    });
  }
}

function restoreCapturedEvent(
  queryClient: QueryClient,
  userID: string,
  eventID: string,
  captured: { slices: CapturedOccurrenceSlice[]; doc?: EventDocument },
  previousEvent: CalendarEvent,
  failedOptimisticEvent: CalendarEvent,
): void {
  const capturedKeySet = new Set(captured.slices.map((s) => JSON.stringify(s.queryKey)));
  for (const [queryKey, data] of queryClient.getQueriesData<CalendarOccurrencesResult>({
    queryKey: ['calendar', userID, 'occurrences'],
  })) {
    if (!data || !Array.isArray(data.items)) continue;
    if (capturedKeySet.has(JSON.stringify(queryKey))) continue;
    if (data.items.some((item) => item.id === eventID && !item.recurrence_id)) {
      queryClient.setQueryData<CalendarOccurrencesResult>(queryKey, {
        ...data,
        items: data.items.filter((item) => !(item.id === eventID && !item.recurrence_id)),
      });
    }
  }
  for (const slice of captured.slices) {
    queryClient.setQueryData<CalendarOccurrencesResult>(slice.queryKey, (cur) => {
      if (!cur || !Array.isArray(cur.items)) return cur;
      const nextItems = cur.items.filter((item) => !(item.id === eventID && !item.recurrence_id));
      const insertAt = Math.min(Math.max(0, slice.index), nextItems.length);
      nextItems.splice(insertAt, 0, slice.event);
      return { ...cur, items: nextItems };
    });
  }
  if (captured.doc) {
    queryClient.setQueryData<EventDocument>(['calendar', userID, 'event', eventID], captured.doc);
  }
  syncEventRecordToIDB(userID, previousEvent, failedOptimisticEvent);
}

export interface OptimisticGridTimeChangeParams {
  queryClient: QueryClient;
  userID: string;
  event: CalendarEvent;
  timeChange: GridTimeChange;
  viewZone: string;
  getEvent?: (id: string) => Promise<EventDocument>;
  patchTiming?: (
    selection: CalendarEvent,
    snapshot: EventDocument,
    change: GridTimeChange,
    viewZone: string,
  ) => Promise<EventDocument>;
  patchRaw?: (
    target: Pick<CalendarEvent, 'id' | 'etag'>,
    body: EditCalendarEventBody,
  ) => Promise<EventDocument>;
  onToast?: (options: ToastOptions) => void;
  /**
   * Optional silent handoff when GET discovers external guests or a received
   * invitation on an event that appeared solo in the occurrence cache. Rolls
   * back the optimistic move/resize without showing an error toast and passes
   * `(event, snapshot, timeChange)` to the callback.
   */
  onDiscoveredGuests?: (
    event: CalendarEvent,
    snapshot: EventDocument,
    timeChange: GridTimeChange,
  ) => void;
}

/**
 * Optimistically moves or resizes a solo Event on the Calendar TimeGrid without
 * waiting for GET -> PATCH, serializes overlapping drags per event ID with ETag
 * chaining, keeps QueryClient + IndexedDB synchronized, and rolls back cleanly
 * to the server-confirmed baseline with an error toast on failure (or silently
 * hands off via `onDiscoveredGuests` when GET reveals guests).
 */
export function executeOptimisticGridTimeChange({
  queryClient,
  userID,
  event,
  timeChange,
  viewZone,
  getEvent = getCalendarEvent,
  patchTiming = (sel, snap, change, zone) => changeEventTiming(sel, snap, change, zone),
  patchRaw = (target, body) => patchCalendarEvent(target, body),
  onToast = showToast,
  onDiscoveredGuests,
}: OptimisticGridTimeChangeParams): Promise<boolean> {
  let nextTimes: { start: string; end: string };
  try {
    nextTimes = computeOptimisticGridTimes(event, timeChange, viewZone);
  } catch (failure) {
    onToast({
      message: timeChange.kind === 'resize' ? 'Could not resize event' : 'Could not move event',
      detail: failure instanceof Error ? failure.message : undefined,
      tone: 'error',
    });
    return Promise.resolve(false);
  }

  const session = beginCalendarOptimisticSession(queryClient, userID, event.id);
  const captured = captureEventInOccurrences(queryClient, userID, event.id);
  // Record true pre-optimistic server-confirmed baseline on the first in-flight drag (H2).
  if (!session.ledger.baselineByID.has(event.id)) {
    session.ledger.baselineByID.set(event.id, {
      slices: captured.slices,
      doc: captured.doc,
      event,
      overlapped: false,
    });
  } else {
    session.ledger.baselineByID.get(event.id)!.overlapped = true;
  }
  const baseline = session.ledger.baselineByID.get(event.id)!;

  const optimisticEvent: CalendarEvent = {
    ...event,
    start: nextTimes.start,
    end: nextTimes.end,
  };

  // Apply instant UI + QueryClient + IndexedDB update BEFORE any network request!
  upsertOccurrenceAcrossCaches(queryClient, userID, optimisticEvent);
  if (captured.doc) {
    queryClient.setQueryData<EventDocument>(['calendar', userID, 'event', event.id], {
      ...captured.doc,
      start: nextTimes.start,
      end: nextTimes.end,
    });
  }
  syncEventRecordToIDB(userID, optimisticEvent, event);

  const prevChain = session.ledger.eventChains.get(event.id);
  const runRequest = async (): Promise<{ ok: boolean; settledDoc?: EventDocument }> => {
    const prevSettledDoc = prevChain ? await prevChain.catch(() => undefined) : undefined;
    try {
      const before =
        prevSettledDoc ??
        (baseline.doc &&
        baseline.doc.etag === baseline.event.etag &&
        baseline.doc.calendar_id === baseline.event.calendar_id
          ? baseline.doc
          : await getEvent(event.id));

      // Re-verify solo status after GET so older servers that omit `has_guests`
      // on occurrences never silently patch an attendee/invitation event (L1).
      if (!prevSettledDoc && !isSoloCalendarEvent(before)) {
        if (onDiscoveredGuests) {
          const isLatest = session.isLatest();
          if (isLatest) {
            restoreCapturedEvent(
              queryClient,
              userID,
              event.id,
              baseline,
              baseline.event,
              optimisticEvent,
            );
            queryClient.setQueryData<EventDocument>(
              ['calendar', userID, 'event', before.id],
              before,
            );
          }
          session.finish(true);
          if (isLatest) {
            if (baseline.overlapped) {
              // Overlapping drags (e.g. move then resize) before GET revealed guests
              // cannot hand off only the latest delta without inventing an unseen time
              // range; roll back cleanly and ask the User to drag again.
              onToast({
                message:
                  timeChange.kind === 'resize' ? 'Could not resize event' : 'Could not move event',
                detail: 'This event has attendees. Try dragging it again.',
                tone: 'error',
              });
            } else {
              onDiscoveredGuests(baseline.event, before, timeChange);
            }
          }
          return { ok: false, settledDoc: undefined };
        }
        throw new APIError(
          412,
          'precondition_failed',
          'This event has attendees. Open it to edit its time.',
        );
      }

      // Build selection from server-confirmed state (prevSettledDoc if earlier drag
      // succeeded, else baseline.event) so a resize following a failed move builds
      // from the real server start time rather than the failed move's optimistic start (H2).
      const effectiveSelection: CalendarEvent = prevSettledDoc
        ? {
            ...baseline.event,
            etag: prevSettledDoc.etag,
            start: prevSettledDoc.start,
            end: prevSettledDoc.end,
          }
        : baseline.event;

      const changed = await patchTiming(effectiveSelection, before, timeChange, viewZone);
      queryClient.setQueryData<EventDocument>(['calendar', userID, 'event', changed.id], changed);

      if (session.isLatest()) {
        const committedOcc = documentToCalendarEvent(changed);
        upsertOccurrenceAcrossCaches(queryClient, userID, committedOcc);
        syncEventRecordToIDB(userID, committedOcc, optimisticEvent);

        const undoBody: EditCalendarEventBody =
          timeChange.kind === 'resize'
            ? { end: before.wall_end ?? '' }
            : { start: before.wall_start, ...(before.wall_end ? { end: before.wall_end } : {}) };
        onToast({
          message: timeChange.kind === 'resize' ? 'Event resized' : 'Event moved',
          action: {
            label: 'Undo',
            run: () => {
              void executeOptimisticUndoTimeChange({
                queryClient,
                userID,
                currentEvent: committedOcc,
                currentDoc: changed,
                restoreDoc: before,
                undoBody,
                kind: timeChange.kind,
                patchRaw,
                onToast,
              });
            },
          },
        });
      }
      session.finish(true);
      return { ok: true, settledDoc: changed };
    } catch (failure) {
      if (session.isLatest()) {
        if (prevSettledDoc) {
          const prevOcc = documentToCalendarEvent(prevSettledDoc);
          upsertOccurrenceAcrossCaches(queryClient, userID, prevOcc);
          queryClient.setQueryData<EventDocument>(
            ['calendar', userID, 'event', event.id],
            prevSettledDoc,
          );
          syncEventRecordToIDB(userID, prevOcc, optimisticEvent);
        } else {
          // Restore from the true server-confirmed baseline so two overlapping
          // failures never strand an unsaved intermediate time on screen (H2).
          restoreCapturedEvent(
            queryClient,
            userID,
            event.id,
            baseline,
            baseline.event,
            optimisticEvent,
          );
        }
      }
      onToast({
        message: timeChange.kind === 'resize' ? 'Could not resize event' : 'Could not move event',
        detail: failure instanceof Error ? failure.message : undefined,
        tone: 'error',
      });
      // Always invalidate after rollback so cancelled queries restart cleanly (M1 / Nit #5).
      session.finish(true);
      return { ok: false, settledDoc: prevSettledDoc };
    }
  };

  const resultPromise = runRequest();
  const chainPromise = resultPromise.then((res) => res.settledDoc);
  session.ledger.eventChains.set(event.id, chainPromise);
  void chainPromise.finally(() => {
    if (session.ledger.eventChains.get(event.id) === chainPromise) {
      session.ledger.eventChains.delete(event.id);
    }
  });
  return resultPromise.then((res) => res.ok);
}

function executeOptimisticUndoTimeChange({
  queryClient,
  userID,
  currentEvent,
  currentDoc,
  restoreDoc,
  undoBody,
  kind,
  patchRaw,
  onToast,
}: {
  queryClient: QueryClient;
  userID: string;
  currentEvent: CalendarEvent;
  currentDoc: EventDocument;
  restoreDoc: EventDocument;
  undoBody: EditCalendarEventBody;
  kind: GridTimeChange['kind'];
  patchRaw: (
    target: Pick<CalendarEvent, 'id' | 'etag'>,
    body: EditCalendarEventBody,
  ) => Promise<EventDocument>;
  onToast: (options: ToastOptions) => void;
}): Promise<boolean> {
  const session = beginCalendarOptimisticSession(queryClient, userID, currentEvent.id);
  const captured = captureEventInOccurrences(queryClient, userID, currentEvent.id);
  if (!session.ledger.baselineByID.has(currentEvent.id)) {
    session.ledger.baselineByID.set(currentEvent.id, {
      slices: captured.slices,
      doc: captured.doc ?? currentDoc,
      event: currentEvent,
      overlapped: false,
    });
  }
  const baseline = session.ledger.baselineByID.get(currentEvent.id)!;

  const optimisticRestored: CalendarEvent = {
    ...currentEvent,
    start: restoreDoc.start,
    end: restoreDoc.end,
  };
  upsertOccurrenceAcrossCaches(queryClient, userID, optimisticRestored);
  queryClient.setQueryData<EventDocument>(['calendar', userID, 'event', currentEvent.id], {
    ...currentDoc,
    start: restoreDoc.start,
    end: restoreDoc.end,
    wall_start: restoreDoc.wall_start,
    wall_end: restoreDoc.wall_end,
  });
  syncEventRecordToIDB(userID, optimisticRestored, currentEvent);

  const prevChain = session.ledger.eventChains.get(currentEvent.id);
  const runUndo = async (): Promise<{ ok: boolean; settledDoc?: EventDocument }> => {
    const prevSettledDoc = prevChain ? await prevChain.catch(() => undefined) : undefined;
    try {
      const target = prevSettledDoc ?? currentDoc;
      const updated = await patchRaw(target, undoBody);
      queryClient.setQueryData<EventDocument>(['calendar', userID, 'event', updated.id], updated);
      if (session.isLatest()) {
        const committed = documentToCalendarEvent(updated);
        upsertOccurrenceAcrossCaches(queryClient, userID, committed);
        syncEventRecordToIDB(userID, committed, optimisticRestored);
      }
      session.finish(true);
      return { ok: true, settledDoc: updated };
    } catch (failure) {
      if (session.isLatest()) {
        if (prevSettledDoc) {
          const prevOcc = documentToCalendarEvent(prevSettledDoc);
          upsertOccurrenceAcrossCaches(queryClient, userID, prevOcc);
          queryClient.setQueryData<EventDocument>(
            ['calendar', userID, 'event', currentEvent.id],
            prevSettledDoc,
          );
          syncEventRecordToIDB(userID, prevOcc, optimisticRestored);
        } else {
          restoreCapturedEvent(
            queryClient,
            userID,
            currentEvent.id,
            baseline,
            baseline.event,
            optimisticRestored,
          );
        }
      }
      onToast({
        message: kind === 'resize' ? 'Could not undo resize' : 'Could not undo move',
        detail: failure instanceof Error ? failure.message : undefined,
        tone: 'error',
      });
      session.finish(true);
      return { ok: false, settledDoc: prevSettledDoc };
    }
  };

  const resultPromise = runUndo();
  const chainPromise = resultPromise.then((res) => res.settledDoc);
  session.ledger.eventChains.set(currentEvent.id, chainPromise);
  void chainPromise.finally(() => {
    if (session.ledger.eventChains.get(currentEvent.id) === chainPromise) {
      session.ledger.eventChains.delete(currentEvent.id);
    }
  });
  return resultPromise.then((res) => res.ok);
}

export interface OptimisticQuickCreateParams {
  queryClient: QueryClient;
  userID: string;
  draft: {
    summary: string;
    location?: string;
    calendar_id: string;
    day: string;
    start: number;
    end: number;
    allDay: boolean;
  };
  viewZone: string;
  idempotencyKey?: string;
  createEvent?: (body: CreateCalendarEventBody, idempotencyKey: string) => Promise<EventDocument>;
  onCreated?: (saved: EventDocument, tempID: string) => void;
  onRollback?: (tempID: string) => void;
  onRetry?: () => void;
  onToast?: (options: ToastOptions) => void;
}

export interface OptimisticQuickCreateHandle {
  readonly tempID: string;
  readonly optimisticEvent: CalendarEvent;
  readonly promise: Promise<EventDocument | undefined>;
}

/**
 * Optimistically inserts a new solo Event from Calendar QuickCreate into all
 * overlapping occurrences caches immediately, then replaces the temp entry with
 * the server-confirmed event + IDB record or rolls back + shows an error toast
 * with Retry on failure.
 */
export function executeOptimisticQuickCreate({
  queryClient,
  userID,
  draft,
  viewZone,
  idempotencyKey: explicitKey,
  createEvent = async (body, key) =>
    requireData(
      await apiClient.POST('/api/v1/calendar/events', {
        body,
        params: { header: { 'Idempotency-Key': key } },
      }),
    ),
  onCreated,
  onRollback,
  onRetry,
  onToast = showToast,
}: OptimisticQuickCreateParams): OptimisticQuickCreateHandle {
  const summary = draft.summary.trim();
  const key = explicitKey ?? newIdempotencyKey();
  const tempID = `${OPTIMISTIC_EVENT_ID_PREFIX}${key}`;
  const bodyTimes = draft.allDay
    ? { start: draft.day, end: addDays(draft.day, 1) }
    : { start: wallTime(draft.day, draft.start), end: wallTime(draft.day, draft.end) };
  const location = draft.location?.trim();
  const body: CreateCalendarEventBody = {
    summary,
    calendar_id: draft.calendar_id,
    ...bodyTimes,
    timezone: draft.allDay ? '' : viewZone,
    ...(location ? { location } : {}),
  };

  const occTimes = computeOptimisticDraftOccurrenceTimes(draft, viewZone);
  const optimisticEvent: CalendarEvent = {
    id: tempID,
    calendar_id: draft.calendar_id,
    summary,
    start: occTimes.start,
    end: occTimes.end,
    editable_start: true,
    recurring: false,
    has_guests: false,
    etag: '',
  };

  const session = beginCalendarOptimisticSession(queryClient, userID, tempID);
  upsertOccurrenceAcrossCaches(queryClient, userID, optimisticEvent);
  // Temp records are NOT written to IDB `records` store until server confirms a real ID (L3).

  const promise = (async (): Promise<EventDocument | undefined> => {
    try {
      const saved = await createEvent(body, key);
      const savedOcc = documentToCalendarEvent(saved);
      upsertOccurrenceAcrossCaches(queryClient, userID, savedOcc, tempID);
      queryClient.setQueryData<EventDocument>(['calendar', userID, 'event', saved.id], saved);
      syncEventRecordToIDB(userID, savedOcc);
      onCreated?.(saved, tempID);
      session.finish(true);
      return saved;
    } catch (failure) {
      removeOccurrenceAcrossCaches(queryClient, userID, tempID);
      onRollback?.(tempID);
      onToast({
        message: `Could not create "${summary}"`,
        detail: failure instanceof Error ? failure.message : undefined,
        tone: 'error',
        ...(onRetry
          ? {
              action: {
                label: 'Retry',
                run: onRetry,
              },
            }
          : {}),
      });
      // Always invalidate on rollback so any cancelled occurrence fetches restart (M1).
      session.finish(true);
      return undefined;
    }
  })();

  return { tempID, optimisticEvent, promise };
}

// Strictly server-confirmed: permanent Calendar Trash deletion never mutates caches optimistically.
export function createPermanentDeleteCalendarEventMutationOptions(
  queryClient: QueryClient,
  userID: string,
  onToast: (options: ToastOptions) => void = showToast,
) {
  return mutationOptions({
    mutationFn: async (eventID: string) => {
      checkResponse(
        await apiClient.DELETE('/api/v1/calendar/trash/{id}', {
          params: { path: { id: eventID } },
        }),
      );
    },
    onSuccess: async () => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['calendar', userID, 'trash'] }),
        queryClient.invalidateQueries({ queryKey: ['calendar', userID, 'search'] }),
      ]);
      onToast({ message: 'Event permanently deleted' });
    },
    onError: (failure) => {
      onToast({
        message: 'Could not delete the event permanently',
        detail: failure instanceof Error ? failure.message : undefined,
        tone: 'error',
      });
    },
  });
}

// Strictly server-confirmed: Empty Calendar Trash never mutates caches optimistically.
export function createEmptyCalendarTrashMutationOptions(
  queryClient: QueryClient,
  userID: string,
  onToast: (options: ToastOptions) => void = showToast,
) {
  return mutationOptions({
    mutationFn: async () => requireData(await apiClient.POST('/api/v1/calendar/trash/empty', {})),
    onSuccess: async () => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['calendar', userID, 'trash'] }),
        queryClient.invalidateQueries({ queryKey: ['calendar', userID, 'calendar-trash'] }),
        queryClient.invalidateQueries({ queryKey: ['calendar', userID, 'search'] }),
      ]);
      onToast({ message: 'Calendar Trash emptied' });
    },
    onError: (failure) => {
      onToast({
        message: 'Could not empty Calendar Trash',
        detail: failure instanceof Error ? failure.message : undefined,
        tone: 'error',
      });
    },
  });
}
