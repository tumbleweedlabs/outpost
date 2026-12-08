import { useNavigate } from '@tanstack/react-router';
import { useCallback } from 'react';
import { useCreateRegistry, type CreateActionSeed } from '../shell/create-actions';
import type { MailAddress } from './api';

export interface MailCalendarSeedSource {
  id?: string | null;
  subject?: string | null;
  from?: MailAddress | null;
  sent_at?: string | null;
  received_at?: string | null;
}

/**
 * Formats the display sender for the private Outpost-only Linked Email preview.
 * Keeps email body excerpts, snippets, and internal Outpost URLs out of synced
 * Calendar event descriptions.
 */
export function formatMailCalendarSender(from?: MailAddress | null): string | undefined {
  const name = from?.name?.trim();
  if (name) return name;
  const address = from?.address?.trim();
  return address || undefined;
}

/**
 * Builds a privacy-scoped `calendar.newEvent` seed from an email:
 * - pre-fills the event title with the email subject (falling back to `(No subject)`)
 * - attaches the source message privately via `linkedEmail` (Outpost-only DB link)
 * - intentionally leaves `description` empty so private email metadata is never
 *   leaked into synced CalDAV/Google calendars or external attendee invitations.
 */
export function buildMailCalendarSeed(message: MailCalendarSeedSource): CreateActionSeed {
  const title = message.subject?.trim() || '(No subject)';
  const messageID = message.id?.trim();
  if (!messageID) {
    return { title };
  }
  const sender = formatMailCalendarSender(message.from);
  const sentAt = (message.sent_at || message.received_at)?.trim() || undefined;
  return {
    title,
    linkedEmail: {
      message_id: messageID,
      subject: title,
      ...(sender ? { sender } : {}),
      ...(sentAt ? { sent_at: sentAt } : {}),
    },
  };
}

/** Queues a pre-filled `calendar.newEvent` action and navigates to `/calendar`. */
export function useAddMailToCalendar() {
  const navigate = useNavigate();
  return useCallback(
    (message: MailCalendarSeedSource) => {
      useCreateRegistry.getState().queuePendingCreate('calendar.newEvent', buildMailCalendarSeed(message));
      void navigate({ to: '/calendar' });
    },
    [navigate],
  );
}
