import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { apiClient } from '../api/client';
import { preferencesQuery } from '../api/queries';
import { requireData } from '../api/result';
import { calendarsQuery } from '../calendar/calendars-query';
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
  const choosing = view?.method === 'request' && !view.saved && view.can_reply;
  const preferences = useQuery({ ...preferencesQuery(userID), enabled: Boolean(view) });
  const calendars = useQuery({ ...calendarsQuery(userID), enabled: Boolean(choosing) });
  const choices = getInvitationCalendars(calendars.data ?? []);
  const [picked, setPicked] = useState<{ messageID: string; calendarID: string }>({ messageID, calendarID: '' });
  const activePicked = picked.messageID === messageID ? picked.calendarID : '';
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

  if (!view) return null;
  const failure = respond.error ?? apply.error;
  return (
    <InviteCard
      invitation={view}
      timezone={preferences.data?.calendar_timezone}
      calendars={choosing ? choices : []}
      calendarID={calendarID}
      onCalendarChange={(nextID) => setPicked({ messageID, calendarID: nextID })}
      pending={respond.isPending || apply.isPending || (Boolean(choosing) && (calendars.isPending || preferences.isPending))}
      error={failure ? failure.message : undefined}
      onRespond={(status) => {
        apply.reset();
        respond.mutate(status);
      }}
      onApply={() => {
        respond.reset();
        apply.mutate();
      }}
    />
  );
}
