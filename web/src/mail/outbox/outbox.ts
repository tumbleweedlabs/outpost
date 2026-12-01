import { useQuery } from '@tanstack/react-query';
import type { components } from '../../api/schema';
import { fieldsFromDraft, type MailDraft } from '../compose/drafts';
import { openCompose } from '../compose/store';

export type OutboxEntry = components['schemas']['MailOutboxResource'];

export const outboxKey = (userID: string) => ['mail', userID, 'outbox'] as const;

// Placeholder rows while the endpoints are built.
const placeholder: OutboxEntry[] = [
  {
    id: 'obx_placeholder1', account_id: 'mac_x', draft_id: 'drf_x', message_id: 'x@example.test',
    subject: 'Quarterly numbers', recipients: ['bob@example.test', 'carol@example.test'],
    status: 'failed', attempts: 1, last_error: 'The mail server refused the message: 550 no such user',
    deliver_at: new Date().toISOString(), sent_copy: 'pending', etag: '"x"',
    created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
  },
  {
    id: 'obx_placeholder2', account_id: 'mac_x', draft_id: 'drf_y', message_id: 'y@example.test',
    subject: 'Lunch on Friday?', recipients: ['dana@example.test'],
    status: 'queued', attempts: 2, last_error: 'The mail server is busy: 451 try again later',
    deliver_at: new Date().toISOString(), sent_copy: 'pending', etag: '"y"',
    created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
  },
];

// The messages still waiting to leave: held for Undo, retrying, or failed.
export function useOutbox(userID: string) {
  return useQuery({
    queryKey: outboxKey(userID),
    queryFn: async () => placeholder,
  });
}

// Placeholder actions until the Outbox endpoints exist.
export async function undoSend(id: string): Promise<MailDraft> {
  throw new Error(`Undo for ${id} is not wired yet.`);
}
export async function sendNow(id: string): Promise<OutboxEntry> {
  throw new Error(`Send now for ${id} is not wired yet.`);
}
export async function retrySend(id: string): Promise<OutboxEntry> {
  throw new Error(`Retry for ${id} is not wired yet.`);
}
export async function discardOutboxEntry(id: string): Promise<void> {
  throw new Error(`Discard for ${id} is not wired yet.`);
}

// undoAndReopen pulls a message back out of the Outbox and opens it in the
// composer as the draft it was sent from.
export async function undoAndReopen(id: string) {
  const draft = await undoSend(id);
  await openCompose({ ...fieldsFromDraft(draft), draft: { id: draft.id, etag: draft.etag } });
}
