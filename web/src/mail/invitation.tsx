import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { apiClient } from '../api/client';
import { preferencesQuery } from '../api/queries';
import { requireData } from '../api/result';
import type { CalendarResource } from '../calendar/dates';
import { InviteCard, type Answer } from './invite-card';

type Page<T> = { items: T[] | null; next_cursor: string | null };

const invitationKey = (userID: string, messageID: string) => ['mail', userID, 'invitation', messageID] as const;

async function allCalendars(signal: AbortSignal) {
  const items: CalendarResource[] = [];
  let after: string | undefined;
  do {
    const page: Page<CalendarResource> = requireData(
      await apiClient.GET('/api/v1/calendars', { signal, params: { query: { after } } }),
    );
    items.push(...(page.items ?? []));
    after = page.next_cursor ?? undefined;
  } while (after);
  return items.sort((a, b) => a.order - b.order);
}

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
  const calendars = useQuery({
    queryKey: ['calendar', userID, 'calendars'],
    queryFn: ({ signal }) => allCalendars(signal),
    enabled: Boolean(choosing),
  });
  const choices = (calendars.data ?? []).filter((c) => !c.read_only && !c.sync_connection_id);
  const [picked, setPicked] = useState('');
  const remembered = preferences.data?.mail_invite_calendar_id;
  const calendarID =
    (choices.some((c) => c.id === picked) && picked) ||
    (choices.some((c) => c.id === remembered) && remembered) ||
    choices[0]?.id ||
    '';

  const settle = (next: typeof view) => {
    queryClient.setQueryData(invitationKey(userID, messageID), next ?? null);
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
      onCalendarChange={setPicked}
      pending={respond.isPending || apply.isPending || (Boolean(choosing) && calendars.isPending)}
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
