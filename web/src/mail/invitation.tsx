import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { apiClient } from '../api/client';
import { preferencesQuery } from '../api/queries';
import { APIError, requireData } from '../api/result';
import { calendarsQuery } from '../calendar/calendars-query';
import type { CounterProposalPayload } from '../calendar/counter-proposal';
import { getInvitationCalendars, resolveInvitationCalendarID } from '../calendar/event-actions';
import { InviteCard, type Answer } from './invite-card';

const invitationKey = (userID: string, messageID: string) => ['mail', userID, 'invitation', messageID] as const;

/** The invite card above a message that carries a calendar invitation. */
export function MailInvitation({ userID, messageID }: { userID: string; messageID: string }) {
  const queryClient = useQueryClient();
  const invitation = useQuery({
    queryKey: invitationKey(userID, messageID),
    queryFn: async ({ signal }) =>
      requireData(
        await apiClient.GET('/api/v1/mail/messages/{id}/invitation', { signal, params: { path: { id: messageID } } }),
      ).invitation ?? null,
  });
  const view = invitation.data;
  const choosing = view?.method === 'request' && !view.saved && (view.can_reply || view.can_counter);
  const preferences = useQuery({ ...preferencesQuery(userID), enabled: Boolean(view) });
  const calendars = useQuery({ ...calendarsQuery(userID), enabled: Boolean(choosing) });
  const choices = getInvitationCalendars(calendars.data ?? []);
  const [picked, setPicked] = useState<{ messageID: string; calendarID: string }>({ messageID, calendarID: '' });
  const [statusNotice, setStatusNotice] = useState<{ messageID: string; text: string }>({ messageID, text: '' });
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
    void queryClient.invalidateQueries({ queryKey: preferencesQuery(userID).queryKey });
  };

  const refreshOnConflict = (error: Error) => {
    if (error instanceof APIError && error.status === 409 && (error.code === 'counter_outdated' || error.code === 'counter_already_handled')) {
      void queryClient.invalidateQueries({ queryKey: invitationKey(userID, messageID) });
    }
  };

  const respond = useMutation({
    mutationFn: async (status: Answer) =>
      requireData(
        await apiClient.POST('/api/v1/mail/messages/{id}/invitation/response', {
          params: { path: { id: messageID } },
          body: { status, ...(choosing && calendarID ? { calendar_id: calendarID } : {}) },
        }),
      ).invitation,
    onSuccess: settle,
  });

  const apply = useMutation({
    mutationFn: async () =>
      requireData(
        await apiClient.POST('/api/v1/mail/messages/{id}/invitation/apply', { params: { path: { id: messageID } } }),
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
  const failure = respond.error ?? apply.error ?? counter.error ?? acceptCounter.error ?? declineCounter.error;
  return (
    <InviteCard
      key={messageID}
      invitation={view}
      timezone={preferences.data?.calendar_timezone}
      calendars={choosing ? choices : []}
      calendarID={calendarID}
      onCalendarChange={(nextID) => setPicked({ messageID, calendarID: nextID })}
      pending={
        respond.isPending ||
        apply.isPending ||
        counter.isPending ||
        acceptCounter.isPending ||
        declineCounter.isPending ||
        (Boolean(choosing) && (calendars.isPending || preferences.isPending))
      }
      error={failure ? failure.message : undefined}
      statusMessage={activeStatus || undefined}
      onRespond={(status) => {
        resetMutations();
        respond.mutate(status);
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
