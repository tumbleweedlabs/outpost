import { useQuery } from '@tanstack/react-query';
import { apiClient } from '../../api/client';
import { checkResponse, requireData } from '../../api/result';
import type { components } from '../../api/schema';
import type { MailDraft } from '../compose/drafts';
import { reopenDraft, type ReplyOrigin } from '../compose/store';

export type OutboxEntry = components['schemas']['MailOutboxResource'];

// Under ['mail', userID], so the mail change stream refreshes it as entries
// are held, retried, sent or fail.
export const outboxKey = (userID: string) => ['mail', userID, 'outbox'] as const;

// The messages still waiting to leave: held for Undo, retrying, or failed.
// Sent ones drop off the list.
export function useOutbox(userID: string) {
  return useQuery({
    queryKey: outboxKey(userID),
    queryFn: async () => requireData(await apiClient.GET('/api/v1/mail/outbox')).items ?? [],
  });
}

// undoSend takes a message back before the mail server has it and returns
// the draft it was sent from. A 409 means it is already on its way.
export async function undoSend(id: string): Promise<MailDraft> {
  return requireData(await apiClient.POST('/api/v1/mail/outbox/{id}/undo', { params: { path: { id } } }));
}

// sendNow skips the rest of the Undo delay or the wait before the next retry.
export async function sendNow(id: string): Promise<OutboxEntry> {
  return requireData(await apiClient.POST('/api/v1/mail/outbox/{id}/send-now', { params: { path: { id } } }));
}

// retrySend hands a failed message to the mail server again.
export const retrySend = sendNow;

// discardOutboxEntry drops a message the mail server does not have. One that
// is already gone counts as discarded.
export async function discardOutboxEntry(id: string): Promise<void> {
  const result = await apiClient.DELETE('/api/v1/mail/outbox/{id}', { params: { path: { id } } });
  if (result.response.status === 404) return;
  checkResponse(result);
}

// undoAndReopen pulls a message back out of the Outbox and opens it in the
// composer as the draft it was sent from, keeping a reply inline if its
// conversation is still open.
export async function undoAndReopen(id: string, origin?: ReplyOrigin) {
  const draft = await undoSend(id);
  await reopenDraft(draft, origin);
}
