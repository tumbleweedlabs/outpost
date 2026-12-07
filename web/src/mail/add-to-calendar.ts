import { useNavigate } from '@tanstack/react-router';
import { useCallback } from 'react';
import { useCreateRegistry, type CreateActionSeed } from '../shell/create-actions';
import type { MailAddress } from './api';

export interface MailCalendarSeedSource {
  subject?: string | null;
  from?: MailAddress | null;
}

/**
 * Formats only the sender line for Calendar event descriptions.
 * Keeps email body excerpts and internal Outpost URLs out of events that may
 * sync to external CalDAV/Google calendars or be shared with future invitees.
 */
export function formatMailCalendarDescription(from?: MailAddress | null): string | undefined {
  const name = from?.name?.trim();
  const address = from?.address?.trim();
  if (name && address && name.toLowerCase() !== address.toLowerCase()) {
    return `From: ${name} <${address}>`;
  }
  const single = address || name;
  return single ? `From: ${single}` : undefined;
}

/** Builds a privacy-scoped `calendar.newEvent` seed from an email's subject and sender only. */
export function buildMailCalendarSeed(message: MailCalendarSeedSource): CreateActionSeed {
  const title = message.subject?.trim() || '(No subject)';
  const description = formatMailCalendarDescription(message.from);
  return description ? { title, description } : { title };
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
