/*
 * Plain TypeScript intent executor for the Web Calendar Event Session.
 *
 * Bridges declarative `CalendarSessionIntent` emissions to live HTTP API calls,
 * TanStack Query caches, optimistic quick-create / pending-deletes handoffs,
 * and global toasts. Contains zero React imports so every mutation settlement,
 * 412 conflict refetch, toast variant, and quiet Undo rollback can be tested
 * directly in Vitest's `node` environment.
 */
import type { QueryClient } from '@tanstack/react-query';
import { apiClient } from '../api/client';
import { newIdempotencyKey } from '../api/idempotency';
import { APIError, requireData } from '../api/result';
import { showToast as showGlobalToast, type ToastOptions } from '../components/ui/toast';
import { formatSeriesTrashToast, formatSingleTrashToast } from '../components/ui/trash-toast';
import { changeEventTiming, patchCalendarEvent } from './event-mutation';
import type {
  CalendarEvent,
  CalendarEventDocument,
  CalendarEventPatch,
  CalendarMutationSettlement,
  CalendarSessionIntent,
  CounterProposalPayload,
  CreateCalendarEventBody,
  EventInvitationSending,
  EventResponseBody,
  GridTimeChange,
  GridTimeChangeUndoAction,
  PreservedCalendarDraft,
  RecurrenceScope,
  ScheduledEventDelete,
} from './event-session';
import {
  executeOptimisticQuickCreate,
  type OptimisticQuickCreateHandle,
  type OptimisticQuickCreateParams,
} from './optimistic';
import { deleteWithUndo, sendCalendarDeleteImmediate, type PendingDelete } from './pending-deletes';
import {
  dismissCalendarRestoreToasts,
  presentCalendarRestoreOutcome,
  respondToRestoredCalendarEvent,
} from './restore-toast';

export interface PatchEventQueryParams {
  scope?: RecurrenceScope;
  recurrence_id?: string;
  send_invitations_from?: string;
  send_invitations_to?: string[];
}

export interface RespondToInvitationResult {
  event: CalendarEventDocument;
  trashID?: string;
}

export interface CalendarEventSessionExecutorDeps {
  createEvent: (
    body: CreateCalendarEventBody,
    idempotencyKey: string,
    invitations?: EventInvitationSending,
  ) => Promise<CalendarEventDocument>;
  patchEvent: (
    target: Pick<CalendarEvent, 'id' | 'etag'>,
    body: CalendarEventPatch,
    query?: PatchEventQueryParams,
  ) => Promise<CalendarEventDocument>;
  duplicateEvent: (
    eventID: string,
    etag: string,
    calendarID: string,
    idempotencyKey: string,
  ) => Promise<CalendarEventDocument>;
  respondToInvitation: (
    eventID: string,
    etag: string,
    body: EventResponseBody,
    idempotencyKey: string,
  ) => Promise<RespondToInvitationResult>;
  proposeNewTime: (
    eventID: string,
    etag: string,
    body: Omit<CounterProposalPayload, 'calendar_id'>,
  ) => Promise<CalendarEventDocument>;
  commitGridTimeChange: (
    selection: CalendarEvent,
    snapshot: CalendarEventDocument,
    timeChange: GridTimeChange,
    timezone: string,
    scope?: RecurrenceScope,
    invitations?: EventInvitationSending,
  ) => Promise<CalendarEventDocument>;
  sendDeleteImmediate: (
    item: PendingDelete,
    settled: () => Promise<void> | void,
  ) => Promise<string | undefined>;
  holdDeleteWithUndo: (item: PendingDelete, settled: () => Promise<void> | void) => void;
  restoreTrashedEvent: (trashID: string, fromUndo: boolean) => Promise<void>;
  dismissRestoreToasts: (eventID: string, recurrenceID?: string) => void;
  runOptimisticQuickCreate: (params: OptimisticQuickCreateParams) => OptimisticQuickCreateHandle;
  newKey: () => string;
  showToast: (options: ToastOptions) => string;
}

export interface CalendarEventSessionEffects {
  clearEventSearchParam?: () => void;
  navigateToDate?: (date: string) => void;
  restoreCalendarFocus?: () => void;
  onSaved?: (event: CalendarEventDocument) => void;
  onResponded?: (event: CalendarEventDocument) => void;
  onEventRemoved?: (eventID: string) => void;
  onQuickCreateStarted?: (tempID: string) => void;
  onQuickCreateCreated?: (saved: CalendarEventDocument, tempID: string) => void;
  onQuickCreateRollback?: (tempID: string) => void;
}

export interface CalendarEventSessionExecutorOptions {
  queryClient: QueryClient;
  userID: string;
  getTimezone: () => string;
  /**
   * Dispatches an `opID`-tagged mutation settlement back into the session and
   * returns any follow-up intents emitted by `settleMutation`.
   */
  onSettlement: (settlement: CalendarMutationSettlement) => CalendarSessionIntent[];
  /**
   * Restores a matching `preservedDraft` cleared optimistically on immediate
   * `scheduleDelete` when the server rejects the `DELETE` request.
   */
  onRollbackImmediateDelete?: (draft: PreservedCalendarDraft) => void;
  effects?: CalendarEventSessionEffects;
  /** Injectable transport/platform overrides for pure Vitest `node` tests. */
  deps?: Partial<CalendarEventSessionExecutorDeps>;
}

export interface CalendarEventSessionExecutor {
  executeIntent: (intent: CalendarSessionIntent) => Promise<void>;
  executeIntents: (intents: readonly CalendarSessionIntent[]) => Promise<void>;
}

/**
 * Serializes invitation query parameters safely. `openapi-fetch` drops empty
 * arrays from query serialization, which the server interprets as "email every
 * affected attendee", so an explicit empty `to` list is treated as a quiet save.
 */
function invitationQueryParams(invitations?: EventInvitationSending): {
  send_invitations_from?: string;
  send_invitations_to?: string[];
} {
  const sendsInvitations = Boolean(
    invitations?.from && (invitations.to === undefined || invitations.to.length > 0),
  );
  if (!sendsInvitations || !invitations) return {};
  return {
    send_invitations_from: invitations.from,
    ...(invitations.to !== undefined ? { send_invitations_to: [...invitations.to] } : {}),
  };
}

function failureSettlement(opID: number, failure: unknown): CalendarMutationSettlement {
  if (failure instanceof APIError) {
    return {
      opID,
      ok: false,
      status: failure.status,
      ...(failure.code ? { code: failure.code } : {}),
      message: failure.message || 'Could not save. Try again.',
    };
  }
  return {
    opID,
    ok: false,
    message:
      failure instanceof Error && failure.message ? failure.message : 'Could not save. Try again.',
  };
}

export function createCalendarEventSessionExecutor({
  queryClient,
  userID,
  getTimezone,
  onSettlement,
  onRollbackImmediateDelete,
  effects,
  deps: overrides,
}: CalendarEventSessionExecutorOptions): CalendarEventSessionExecutor {
  const presentToast = overrides?.showToast ?? showGlobalToast;

  const defaultRestoreTrashedEvent = async (trashID: string, fromUndo: boolean): Promise<void> => {
    try {
      const restored = requireData(
        await apiClient.POST('/api/v1/calendar/trash/{id}/restore', {
          params: { path: { id: trashID } },
        }),
      );
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['calendar', userID] }),
        queryClient.invalidateQueries({ queryKey: ['tasks', userID] }),
        queryClient.invalidateQueries({ queryKey: ['mail', userID, 'invitation'] }),
      ]);
      presentCalendarRestoreOutcome({
        restored,
        fromUndo,
        timezone: getTimezone(),
        showToast: presentToast,
        respondToRestored: async (target, status, scope, recurrenceID, idempotencyKey) => {
          await respondToRestoredCalendarEvent({
            queryClient,
            userID,
            restored: target,
            status,
            scope,
            recurrenceID,
            idempotencyKey,
            onResponded: effects?.onResponded,
          });
        },
      });
    } catch (failure) {
      presentToast({
        message: 'Could not restore the event',
        detail: failure instanceof Error ? failure.message : undefined,
        tone: 'error',
      });
    }
  };

  const deps: CalendarEventSessionExecutorDeps = {
    async createEvent(body, idempotencyKey, invitations) {
      const query = invitationQueryParams(invitations);
      return requireData(
        await apiClient.POST('/api/v1/calendar/events', {
          body,
          params: {
            ...(Object.keys(query).length > 0 ? { query } : {}),
            header: { 'Idempotency-Key': idempotencyKey },
          },
        }),
      );
    },
    patchEvent: (target, body, query) => patchCalendarEvent(target, body, query),
    async duplicateEvent(eventID, etag, calendarID, idempotencyKey) {
      return requireData(
        await apiClient.POST('/api/v1/calendar/events/{id}/duplicate', {
          body: { calendar_id: calendarID },
          params: {
            path: { id: eventID },
            header: {
              'If-Match': etag,
              'Idempotency-Key': idempotencyKey,
            },
          },
        }),
      );
    },
    async respondToInvitation(eventID, etag, body, idempotencyKey) {
      const res = await apiClient.POST('/api/v1/calendar/events/{id}/response', {
        params: {
          path: { id: eventID },
          header: {
            'If-Match': etag,
            'Idempotency-Key': idempotencyKey,
          },
        },
        body,
      });
      const event = requireData(res);
      const trashID = res.response.headers.get('X-Outpost-Trash-Id')?.trim() || undefined;
      return { event, trashID };
    },
    async proposeNewTime(eventID, etag, body) {
      return requireData(
        await apiClient.POST('/api/v1/calendar/events/{id}/counter', {
          params: { path: { id: eventID }, header: { 'If-Match': etag } },
          body,
        }),
      );
    },
    commitGridTimeChange: (selection, snapshot, timeChange, timezone, scope, invitations) =>
      changeEventTiming(selection, snapshot, timeChange, timezone, scope, invitations),
    sendDeleteImmediate: (item, settled) => sendCalendarDeleteImmediate(item, settled),
    holdDeleteWithUndo: (item, settled) => deleteWithUndo(item, settled),
    restoreTrashedEvent: defaultRestoreTrashedEvent,
    dismissRestoreToasts: dismissCalendarRestoreToasts,
    runOptimisticQuickCreate: executeOptimisticQuickCreate,
    newKey: newIdempotencyKey,
    showToast: presentToast,
    ...overrides,
  };

  const invalidateCalendar = () =>
    queryClient.invalidateQueries({ queryKey: ['calendar', userID] }).catch(() => undefined);

  const invalidateCalendarAndInvitations = () =>
    Promise.all([
      queryClient.invalidateQueries({ queryKey: ['calendar', userID] }),
      queryClient.invalidateQueries({ queryKey: ['mail', userID, 'invitation'] }),
    ]).catch(() => undefined);

  const cacheEventDetails = (
    eventID: string,
    doc: CalendarEventDocument,
    recurrenceID?: string,
  ) => {
    if (recurrenceID) {
      queryClient.setQueryData<CalendarEventDocument>(
        ['calendar', userID, 'event', eventID, recurrenceID],
        doc,
      );
    } else {
      queryClient.setQueryData<CalendarEventDocument>(['calendar', userID, 'event', eventID], doc);
    }
  };

  /**
   * Invalidates Calendar/Tasks/Mail caches after deleting or declining an event
   * WITHOUT triggering a refetch on the deleted event's own detail query (which
   * would 404 if a view observer is still detaching). Inactive cached entries
   * for the deleted event are removed cleanly.
   */
  const invalidateAfterDelete = async (eventID: string) => {
    await Promise.all([
      queryClient.invalidateQueries({
        queryKey: ['calendar', userID],
        predicate: (query) =>
          !(
            query.queryKey[0] === 'calendar' &&
            query.queryKey[1] === userID &&
            query.queryKey[2] === 'event' &&
            query.queryKey[3] === eventID
          ),
      }),
      queryClient.invalidateQueries({ queryKey: ['tasks', userID] }),
      queryClient.invalidateQueries({ queryKey: ['mail', userID, 'invitation'] }),
    ]).catch(() => undefined);
    queryClient.removeQueries({
      queryKey: ['calendar', userID, 'event', eventID],
      type: 'inactive',
    });
  };

  const showTrashUndoToast = ({
    title,
    scope,
    trashID,
    deletedTasks,
  }: {
    title?: string;
    scope?: RecurrenceScope;
    trashID?: string;
    deletedTasks?: boolean;
  }) => {
    const trashCopy =
      scope === 'series' ? formatSeriesTrashToast(title) : formatSingleTrashToast(title, 'event');
    deps.showToast({
      ...trashCopy,
      ...(deletedTasks
        ? { detail: 'Linked tasks stay in Tasks Trash; Undo restores only the event.' }
        : {}),
      ...(trashID
        ? {
            action: {
              label: 'Undo',
              run: () => {
                void deps.restoreTrashedEvent(trashID, true).catch(() => undefined);
              },
            },
          }
        : {}),
    });
  };

  const runQuietGridUndo = async (undo: GridTimeChangeUndoAction) => {
    try {
      // Quiet rollback PATCH: NEVER passes `send_invitations_from` / `send_invitations_to`.
      const reverted = await deps.patchEvent(
        { id: undo.eventID, etag: undo.etag },
        undo.body,
        undefined,
      );
      cacheEventDetails(reverted.id, reverted);
      await invalidateCalendar();
    } catch (failure) {
      if (failure instanceof APIError && failure.status === 412) {
        await invalidateCalendar();
      }
      deps.showToast({
        message: undo.action === 'resize' ? 'Could not undo resize' : 'Could not undo move',
        detail: failure instanceof Error ? failure.message : undefined,
        tone: 'error',
      });
    }
  };

  /**
   * Settles the failure FIRST so the session marks `conflictStale: true` before
   * its emitted `refetchEvent` intent runs. This guarantees 412 conflict rebasing
   * at the invite/editor steps observes the fresh ETag AFTER `conflictStale` is set
   * and avoids duplicate Calendar refetches.
   */
  const handleFailure = async (opID: number, failure: unknown) => {
    const followUp = onSettlement(failureSettlement(opID, failure));
    if (followUp.length > 0) {
      await executeIntents(followUp);
    } else if (failure instanceof APIError && failure.status === 412) {
      await invalidateCalendar();
    }
  };

  async function settle(settlement: CalendarMutationSettlement): Promise<void> {
    const followUp = onSettlement(settlement);
    if (followUp.length > 0) {
      await executeIntents(followUp);
    }
  }

  async function executeDeleteHandoff(
    item: ScheduledEventDelete,
    clearedDraft?: PreservedCalendarDraft,
  ): Promise<void> {
    deps.dismissRestoreToasts(item.id, item.recurrenceID);
    effects?.onEventRemoved?.(item.id);

    const sendsCancellations = Boolean(item.sendFrom && item.sendTo && item.sendTo.length > 0);
    if (sendsCancellations) {
      deps.holdDeleteWithUndo(item, () => invalidateAfterDelete(item.id));
      return;
    }

    // Defensive guard: never send `send_invitations_from` with an empty `send_invitations_to`
    // list, because openapi-fetch drops empty arrays and the server interprets that as "email all".
    const safeItem: ScheduledEventDelete =
      item.sendFrom || item.sendTo ? { ...item, sendFrom: undefined, sendTo: undefined } : item;

    const isPartialScope = safeItem.scope === 'occurrence' || safeItem.scope === 'following';
    await queryClient
      .cancelQueries({ queryKey: ['calendar', userID, 'event', safeItem.id] })
      .catch(() => undefined);
    let trashID = isPartialScope ? '' : safeItem.id;
    try {
      const headerTrashID = await deps.sendDeleteImmediate(safeItem, () =>
        invalidateAfterDelete(safeItem.id),
      );
      if (headerTrashID) {
        trashID = headerTrashID;
      }
    } catch (failure) {
      if (clearedDraft) {
        onRollbackImmediateDelete?.(clearedDraft);
      }
      deps.showToast({
        message: 'Could not delete the event',
        detail: failure instanceof Error ? failure.message : undefined,
        tone: 'error',
      });
      return;
    }

    if (isPartialScope && !trashID) {
      deps.showToast({
        message: safeItem.scope === 'following' ? 'Following events deleted' : 'Event deleted',
        detail: 'This recurrence rule could not be saved to Trash.',
      });
      return;
    }

    showTrashUndoToast({
      title: safeItem.title,
      scope: safeItem.scope,
      trashID: trashID || undefined,
      deletedTasks: safeItem.followingTasksAction === 'delete',
    });
  }

  async function executeIntent(intent: CalendarSessionIntent): Promise<void> {
    switch (intent.kind) {
      case 'createEvent': {
        let created: CalendarEventDocument;
        try {
          created = await deps.createEvent(intent.body, intent.idempotencyKey, intent.invitations);
        } catch (failure) {
          await handleFailure(intent.opID, failure);
          return;
        }
        cacheEventDetails(created.id, created);
        await invalidateCalendar();
        await settle({ opID: intent.opID, ok: true, event: created });
        effects?.onSaved?.(created);
        return;
      }

      case 'patchEvent': {
        const queryParams: PatchEventQueryParams = {
          ...(intent.scope === 'series'
            ? { scope: 'series' as const }
            : intent.scope
              ? {
                  scope: intent.scope,
                  ...(intent.recurrenceID ? { recurrence_id: intent.recurrenceID } : {}),
                }
              : {}),
          ...invitationQueryParams(intent.invitations),
        };
        const query = Object.keys(queryParams).length > 0 ? queryParams : undefined;
        let patched: CalendarEventDocument;
        try {
          patched = await deps.patchEvent(
            { id: intent.eventID, etag: intent.etag },
            intent.body,
            query,
          );
        } catch (failure) {
          await handleFailure(intent.opID, failure);
          return;
        }
        if (!intent.scope) {
          cacheEventDetails(patched.id, patched);
        }
        await invalidateCalendar();
        await settle({ opID: intent.opID, ok: true, event: patched });
        if (!intent.scope) {
          effects?.onSaved?.(patched);
        }
        return;
      }

      case 'duplicateEvent': {
        let duplicated: CalendarEventDocument;
        try {
          duplicated = await deps.duplicateEvent(
            intent.eventID,
            intent.etag,
            intent.calendarID,
            intent.idempotencyKey,
          );
        } catch (failure) {
          await handleFailure(intent.opID, failure);
          return;
        }
        await invalidateCalendar();
        await settle({ opID: intent.opID, ok: true, event: duplicated });
        effects?.onSaved?.(duplicated);
        return;
      }

      case 'respondToInvitation': {
        if (intent.status === 'declined') {
          await queryClient
            .cancelQueries({ queryKey: ['calendar', userID, 'event', intent.eventID] })
            .catch(() => undefined);
        }
        let result: RespondToInvitationResult;
        try {
          result = await deps.respondToInvitation(
            intent.eventID,
            intent.etag,
            intent.body,
            intent.idempotencyKey,
          );
        } catch (failure) {
          await handleFailure(intent.opID, failure);
          return;
        }
        const { event: responded, trashID } = result;
        deps.dismissRestoreToasts(intent.eventID, intent.recurrenceID);
        if (intent.status === 'declined') {
          const effectiveTrashID =
            trashID || (intent.scope === 'occurrence' ? undefined : intent.eventID);
          effects?.onEventRemoved?.(intent.eventID);
          // Settle first so the active view detaches before cleaning up deleted event queries.
          await settle({ opID: intent.opID, ok: true, event: responded });
          await invalidateAfterDelete(intent.eventID);
          showTrashUndoToast({
            title: intent.title,
            scope: intent.scope,
            trashID: effectiveTrashID,
          });
        } else {
          cacheEventDetails(intent.eventID, responded, intent.recurrenceID);
          if (intent.recurrenceID && intent.scope === 'series') {
            cacheEventDetails(intent.eventID, responded);
          }
          await invalidateCalendarAndInvitations();
          await settle({ opID: intent.opID, ok: true, event: responded });
          effects?.onResponded?.(responded);
        }
        return;
      }

      case 'declineOnDelete': {
        const { item } = intent;
        const isPartialScope = item.scope === 'occurrence' || item.scope === 'following';
        await queryClient
          .cancelQueries({ queryKey: ['calendar', userID, 'event', item.id] })
          .catch(() => undefined);
        let trashID = isPartialScope ? '' : item.id;
        try {
          const headerTrashID = await deps.sendDeleteImmediate(item, () =>
            invalidateAfterDelete(item.id),
          );
          if (headerTrashID) {
            trashID = headerTrashID;
          }
        } catch (failure) {
          await handleFailure(intent.opID, failure);
          return;
        }
        deps.dismissRestoreToasts(item.id, item.recurrenceID);
        effects?.onEventRemoved?.(item.id);
        await settle({ opID: intent.opID, ok: true });
        queryClient.removeQueries({
          queryKey: ['calendar', userID, 'event', item.id],
          type: 'inactive',
        });
        showTrashUndoToast({
          title: item.title,
          scope: item.scope,
          trashID: trashID || undefined,
          deletedTasks: item.followingTasksAction === 'delete',
        });
        return;
      }

      case 'proposeNewTime': {
        let countered: CalendarEventDocument;
        try {
          countered = await deps.proposeNewTime(intent.eventID, intent.etag, intent.body);
        } catch (failure) {
          await handleFailure(intent.opID, failure);
          return;
        }
        deps.dismissRestoreToasts(intent.eventID, undefined);
        cacheEventDetails(intent.eventID, countered);
        await invalidateCalendarAndInvitations();
        await settle({ opID: intent.opID, ok: true, event: countered });
        effects?.onResponded?.(countered);
        return;
      }

      case 'commitGridTimeChange': {
        let updated: CalendarEventDocument;
        try {
          updated = await deps.commitGridTimeChange(
            intent.selection,
            intent.snapshot,
            intent.timeChange,
            getTimezone(),
            intent.scope,
            intent.invitations,
          );
        } catch (failure) {
          await handleFailure(intent.opID, failure);
          return;
        }
        if (!intent.scope) {
          cacheEventDetails(updated.id, updated);
        }
        await invalidateCalendar();
        await settle({ opID: intent.opID, ok: true, event: updated });
        return;
      }

      case 'scheduleDelete': {
        await executeDeleteHandoff(intent.item, intent.clearedDraft);
        return;
      }

      case 'optimisticQuickCreate': {
        const submitQuickCreate = (key?: string) =>
          deps.runOptimisticQuickCreate({
            queryClient,
            userID,
            draft: intent.draft,
            viewZone: intent.timezone,
            ...(key ? { idempotencyKey: key } : {}),
            onCreated: (saved, tempID) => {
              effects?.onQuickCreateCreated?.(saved, tempID);
            },
            onRollback: (tempID) => {
              effects?.onQuickCreateRollback?.(tempID);
            },
            onRetry: () => {
              const retryHandle = submitQuickCreate(deps.newKey());
              effects?.onQuickCreateStarted?.(retryHandle.tempID);
            },
            onToast: deps.showToast,
          });
        const handle = submitQuickCreate();
        effects?.onQuickCreateStarted?.(handle.tempID);
        return;
      }

      case 'clearEventSearchParam': {
        effects?.clearEventSearchParam?.();
        return;
      }

      case 'navigateToDate': {
        effects?.navigateToDate?.(intent.date);
        return;
      }

      case 'restoreCalendarFocus': {
        effects?.restoreCalendarFocus?.();
        return;
      }

      case 'refetchEvent': {
        const eventKey = intent.recurrenceID
          ? (['calendar', userID, 'event', intent.eventID, intent.recurrenceID] as const)
          : (['calendar', userID, 'event', intent.eventID] as const);
        await Promise.all([
          queryClient.invalidateQueries({ queryKey: eventKey }),
          queryClient.invalidateQueries({ queryKey: ['calendar', userID] }),
        ]).catch(() => undefined);
        return;
      }

      case 'showToast': {
        const tone: ToastOptions['tone'] = intent.tone === 'error' ? 'error' : 'neutral';
        const undo = intent.undo;
        let undoStarted = false;
        deps.showToast({
          message: intent.message,
          ...(intent.detail ? { detail: intent.detail } : {}),
          tone,
          ...(undo
            ? {
                action: {
                  label: 'Undo',
                  run: () => {
                    if (undoStarted) return;
                    undoStarted = true;
                    return runQuietGridUndo(undo);
                  },
                },
              }
            : {}),
        });
        return;
      }
    }
  }

  async function executeIntents(intents: readonly CalendarSessionIntent[]): Promise<void> {
    if (intents.length === 0) return;
    await Promise.all(intents.map((intent) => executeIntent(intent)));
  }

  return { executeIntent, executeIntents };
}
