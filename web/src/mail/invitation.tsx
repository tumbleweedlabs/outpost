import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { apiClient } from '../api/client';
import { preferencesQuery } from '../api/queries';
import { APIError, requireData } from '../api/result';
import type { components } from '../api/schema';
import { calendarsQuery } from '../calendar/calendars-query';
import type { CounterProposalPayload } from '../calendar/counter-proposal';
import { getInvitationCalendars, resolveInvitationCalendarID } from '../calendar/event-actions';
import { useDateTimePreferences } from '../lib/date-time';
import { syncConnectionsKey } from '../settings/sync-queries';
import {
  buildMailInvitationResponseBody,
  getInviteCardState,
  InviteCard,
  type MailInviteResponseRequest,
} from './invite-card';
import {
  createIdempotencyKeyTracker,
  dismissDeclineTrashToast,
  dismissRestoreToastForEvent,
  restoreDeclinedMailEvent,
  showMailDeclineTrashToast,
} from './invitation-rsvp';

const invitationKey = (userID: string, messageID: string) =>
  ['mail', userID, 'invitation', messageID] as const;

/** The invite card above a message that carries a calendar invitation. */
export function MailInvitation({ userID, messageID }: { userID: string; messageID: string }) {
  const queryClient = useQueryClient();
  const dateTimePrefs = useDateTimePreferences(userID);
  const retryTrackerRef = useRef(createIdempotencyKeyTracker());

  useEffect(() => {
    retryTrackerRef.current.reset();
  }, [messageID]);

  const invitation = useQuery({
    queryKey: invitationKey(userID, messageID),
    queryFn: async ({ signal }) =>
      requireData(
        await apiClient.GET('/api/v1/mail/messages/{id}/invitation', {
          signal,
          params: { path: { id: messageID } },
        }),
      ).invitation ?? null,
  });
  const view = invitation.data;
  const derivedState = view ? getInviteCardState(view) : undefined;
  const choosing = Boolean(derivedState?.choosing);
  const syncedSaved = Boolean(view?.saved?.synced);
  const preferences = useQuery({ ...preferencesQuery(userID), enabled: Boolean(view) });
  const calendars = useQuery({ ...calendarsQuery(userID), enabled: choosing || syncedSaved });
  const syncConnections = useQuery({
    queryKey: syncConnectionsKey(userID),
    enabled: syncedSaved,
    queryFn: async ({ signal }) => {
      const items: components['schemas']['SyncConnectionResource'][] = [];
      let after: string | undefined;
      do {
        const page = requireData(
          await apiClient.GET('/api/v1/sync/connections', { signal, params: { query: { after } } }),
        );
        items.push(...(page.items ?? []));
        after = page.next_cursor ?? undefined;
      } while (after);
      return items;
    },
  });
  const choices = getInvitationCalendars(calendars.data ?? []);
  const savedCalendar = syncedSaved
    ? calendars.data?.find((calendar) => calendar.id === view?.saved?.calendar_id)
    : undefined;
  const isCalDAVSynced = Boolean(
    syncedSaved &&
    savedCalendar?.sync_connection_id &&
    syncConnections.data?.some(
      (connection) =>
        connection.id === savedCalendar.sync_connection_id && connection.kind === 'caldav',
    ),
  );
  const [picked, setPicked] = useState<{ messageID: string; calendarID: string }>({
    messageID,
    calendarID: '',
  });
  const [statusNotice, setStatusNotice] = useState<{ messageID: string; text: string }>({
    messageID,
    text: '',
  });
  const activePicked = picked.messageID === messageID ? picked.calendarID : '';
  const activeStatus = statusNotice.messageID === messageID ? statusNotice.text : '';
  const calendarID = resolveInvitationCalendarID(calendars.data ?? [], {
    picked: activePicked,
    defaultID: preferences.data?.calendar_default_id,
    lastPickedID: preferences.data?.mail_invite_calendar_id,
  });

  const settle = (next: typeof view) => {
    queryClient.setQueryData(invitationKey(userID, messageID), next ?? null);
    void queryClient.invalidateQueries({
      queryKey: ['mail', userID, 'invitation'],
      predicate: (query) => query.queryKey[3] !== messageID,
    });
    void queryClient.invalidateQueries({ queryKey: ['calendar', userID] });
    void queryClient.invalidateQueries({ queryKey: ['tasks', userID] });
    void queryClient.invalidateQueries({ queryKey: preferencesQuery(userID).queryKey });
  };

  const refreshOnConflict = (error: Error) => {
    if (
      error instanceof APIError &&
      error.status === 409 &&
      (error.code === 'counter_outdated' || error.code === 'counter_already_handled')
    ) {
      void queryClient.invalidateQueries({ queryKey: invitationKey(userID, messageID) });
    }
  };

  const respond = useMutation({
    mutationFn: async (
      input: MailInviteResponseRequest & { priorEventID?: string; wasAlreadyTrashed?: boolean },
    ) => {
      const {
        priorEventID: _priorEventID,
        wasAlreadyTrashed: _wasAlreadyTrashed,
        ...request
      } = input;
      const body = buildMailInvitationResponseBody(request, {
        calendarID: choosing && calendarID ? calendarID : undefined,
      });
      const idempotencyKey = retryTrackerRef.current.getKey({ messageID, body });
      const res = await apiClient.POST('/api/v1/mail/messages/{id}/invitation/response', {
        params: {
          path: { id: messageID },
          header: { 'Idempotency-Key': idempotencyKey },
        },
        body,
      });
      const data = requireData(res);
      const headerTrashID = res.response.headers.get('X-Outpost-Trash-Id')?.trim() || undefined;
      return {
        invitation: data.invitation,
        trashID:
          headerTrashID ||
          (data.invitation?.saved?.trashed ? data.invitation.saved.event_id : undefined),
      };
    },
    onSuccess: ({ invitation: next, trashID }, input) => {
      retryTrackerRef.current.reset();
      const priorEventID = input.priorEventID ?? view?.saved?.event_id;
      const targetEventID = next?.saved?.event_id ?? priorEventID;
      const recurrenceID = next?.recurrence_id ?? view?.recurrence_id;
      if (priorEventID) {
        dismissRestoreToastForEvent(priorEventID, recurrenceID);
      }
      if (targetEventID && targetEventID !== priorEventID) {
        dismissRestoreToastForEvent(targetEventID, recurrenceID);
      }
      if (input.status !== 'declined') {
        if (priorEventID) dismissDeclineTrashToast(priorEventID);
        if (targetEventID && targetEventID !== priorEventID)
          dismissDeclineTrashToast(targetEventID);
      }
      settle(next);
      if (
        input.status === 'declined' &&
        next?.saved?.trashed &&
        (trashID || input.wasAlreadyTrashed)
      ) {
        const title = next.summary || view?.summary || 'Untitled event';
        const isRecurringSeries = Boolean(
          (next.recurrence_summary || view?.recurrence_summary) && !next.occurrence,
        );
        showMailDeclineTrashToast({
          title,
          isRecurringSeries,
          trashID,
          wasAlreadyTrashed: Boolean(input.wasAlreadyTrashed),
          notify: input.notify !== false,
          onUndo: (undoTrashID) => {
            void restoreDeclinedMailEvent({
              queryClient,
              userID,
              trashID: undoTrashID,
              timezone: dateTimePrefs.timezone,
            });
          },
        });
      }
    },
  });

  const apply = useMutation({
    mutationFn: async () =>
      requireData(
        await apiClient.POST('/api/v1/mail/messages/{id}/invitation/apply', {
          params: { path: { id: messageID } },
        }),
      ).invitation,
    onSuccess: settle,
  });

  const counter = useMutation({
    mutationFn: async (payload: CounterProposalPayload) =>
      requireData(
        await apiClient.POST('/api/v1/mail/messages/{id}/invitation/counter', {
          params: { path: { id: messageID } },
          body: payload,
        }),
      ).invitation,
    onSuccess: (next) => {
      settle(next);
      setStatusNotice({ messageID, text: 'Time proposal sent.' });
    },
  });

  const acceptCounter = useMutation({
    mutationFn: async () =>
      requireData(
        await apiClient.POST('/api/v1/mail/messages/{id}/invitation/counter/accept', {
          params: { path: { id: messageID } },
        }),
      ).invitation,
    onSuccess: settle,
    onError: refreshOnConflict,
  });

  const declineCounter = useMutation({
    mutationFn: async (comment: string) =>
      requireData(
        await apiClient.POST('/api/v1/mail/messages/{id}/invitation/counter/decline', {
          params: { path: { id: messageID } },
          body: comment ? { comment } : {},
        }),
      ).invitation,
    onSuccess: settle,
    onError: refreshOnConflict,
  });

  const resetMutations = () => {
    setStatusNotice({ messageID, text: '' });
    respond.reset();
    apply.reset();
    counter.reset();
    acceptCounter.reset();
    declineCounter.reset();
  };

  if (!view) return null;
  const failure =
    respond.error ?? apply.error ?? counter.error ?? acceptCounter.error ?? declineCounter.error;
  return (
    <InviteCard
      key={messageID}
      invitation={view}
      userID={userID}
      calendars={choosing ? choices : []}
      calendarID={calendarID}
      isCalDAVSynced={isCalDAVSynced}
      onCalendarChange={(nextID) => setPicked({ messageID, calendarID: nextID })}
      pending={
        respond.isPending ||
        apply.isPending ||
        counter.isPending ||
        acceptCounter.isPending ||
        declineCounter.isPending ||
        (choosing && (calendars.isPending || preferences.isPending)) ||
        (syncedSaved && (calendars.isPending || syncConnections.isPending))
      }
      error={failure ? failure.message : undefined}
      statusMessage={activeStatus || undefined}
      onRespond={(request, callbacks) => {
        resetMutations();
        respond.mutate(
          {
            ...request,
            priorEventID: view.saved?.event_id,
            wasAlreadyTrashed: Boolean(view.saved?.trashed),
          },
          {
            onSuccess: () => callbacks?.onSuccess?.(),
          },
        );
      }}
      onApply={() => {
        resetMutations();
        apply.mutate();
      }}
      onCounter={(payload, callbacks) => {
        resetMutations();
        counter.mutate(payload, {
          onSuccess: () => callbacks?.onSuccess?.(),
        });
      }}
      onAcceptCounter={() => {
        resetMutations();
        acceptCounter.mutate();
      }}
      onDeclineCounter={(comment, callbacks) => {
        resetMutations();
        declineCounter.mutate(comment, {
          onSuccess: () => callbacks?.onSuccess?.(),
        });
      }}
    />
  );
}
