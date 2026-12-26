import { useNavigate } from '@tanstack/react-router';
import { useCallback } from 'react';
import { apiClient } from '../api/client';
import type { components } from '../api/schema';
import { closeToast, showToast } from '../components/ui/toast';
import { useDateTimePreferences } from '../lib/date-time';
import { useCreateRegistry, type CreateActionSeed } from '../shell/create-actions';
import type { MailAddress } from './api';

export type MailCalendarSuggestion = components['schemas']['MailCalendarSuggestionResource'];

export interface MailCalendarSeedSource {
  id?: string | null;
  subject?: string | null;
  from?: MailAddress | null;
  sent_at?: string | null;
  received_at?: string | null;
}

const SUGGESTION_TIMEOUT_MS = 2000;
const PENDING_TOAST_DELAY_MS = 250;
const PENDING_TOAST_ID = 'mail-add-to-calendar-pending';

let activeRequestSeq = 0;
let activeRequestController: AbortController | null = null;
let activePendingToastTimer: number | null = null;

function clearPendingToast() {
  if (activePendingToastTimer !== null) {
    window.clearTimeout(activePendingToastTimer);
    activePendingToastTimer = null;
  }
  closeToast(PENDING_TOAST_ID);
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
 * Builds a privacy-scoped `calendar.newEvent` seed from an email and an optional
 * server-side calendar suggestion:
 * - pre-fills the event title with the email subject (falling back to `(No subject)`)
 * - attaches the source message privately via `linkedEmail` (Outpost-only DB link)
 * - merges inferred date/time, URL, and labeled location when available
 * - intentionally leaves `description` empty so private email body text is never
 *   leaked into synced CalDAV/Google calendars or external attendee invitations.
 */
export function buildMailCalendarSeed(
  message: MailCalendarSeedSource,
  suggestion?: MailCalendarSuggestion | null,
): CreateActionSeed {
  const title = message.subject?.trim() || '(No subject)';
  const messageID = message.id?.trim();

  const start = suggestion?.start?.trim() || undefined;
  const end = start ? suggestion?.end?.trim() || undefined : undefined;
  const allDay = Boolean(start && suggestion?.all_day);
  const timezone = start && !allDay ? suggestion?.timezone?.trim() || undefined : undefined;
  const url = suggestion?.url?.trim() || undefined;
  const location = suggestion?.location?.trim() || undefined;
  const locationSuggestion = !location ? suggestion?.location_suggestion?.trim() || undefined : undefined;
  const inferred = Boolean(suggestion?.inferred && (start || url || location || locationSuggestion));

  const suggestionFields: Partial<CreateActionSeed> = {
    ...(start ? { start } : {}),
    ...(end ? { end } : {}),
    ...(allDay ? { allDay: true } : {}),
    ...(timezone ? { timezone } : {}),
    ...(url ? { url } : {}),
    ...(location ? { location } : {}),
    ...(locationSuggestion ? { locationSuggestion } : {}),
    ...(inferred ? { inferred: true } : {}),
  };

  if (!messageID) {
    return { title, ...suggestionFields };
  }
  const sender = formatMailCalendarSender(message.from);
  const sentAt = (message.sent_at || message.received_at)?.trim() || undefined;
  return {
    title,
    ...suggestionFields,
    linkedEmail: {
      message_id: messageID,
      subject: title,
      ...(sender ? { sender } : {}),
      ...(sentAt ? { sent_at: sentAt } : {}),
    },
  };
}

/**
 * Fetches smart calendar suggestions for an email (with a ~2s timeout and
 * graceful fallback to the basic subject + linkedEmail seed), queues
 * `calendar.newEvent`, and navigates to `/calendar`.
 *
 * Request state is tracked at module scope so collapsing a message card mid-fetch
 * does not drop the action, while navigating away from Mail or clicking Cancel
 * cleanly aborts without hijacking the screen.
 */
export function useAddMailToCalendar() {
  const navigate = useNavigate();
  const { timezone } = useDateTimePreferences();

  return useCallback(
    (message: MailCalendarSeedSource) => {
      const seq = ++activeRequestSeq;
      activeRequestController?.abort();
      clearPendingToast();

      const messageID = message.id?.trim();
      if (!messageID) {
        activeRequestController = null;
        useCreateRegistry.getState().queuePendingCreate('calendar.newEvent', buildMailCalendarSeed(message));
        void navigate({ to: '/calendar' });
        return;
      }

      const startedInMail = window.location.pathname === '/mail' || window.location.pathname.startsWith('/mail/');
      const controller = new AbortController();
      activeRequestController = controller;
      let timedOut = false;
      let cancelledByUser = false;

      const timeoutTimer = window.setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, SUGGESTION_TIMEOUT_MS);

      activePendingToastTimer = window.setTimeout(() => {
        activePendingToastTimer = null;
        if (activeRequestSeq !== seq || controller.signal.aborted) return;
        showToast({
          id: PENDING_TOAST_ID,
          message: 'Preparing calendar event…',
          duration: 0,
          action: {
            label: 'Cancel',
            run: () => {
              cancelledByUser = true;
              controller.abort();
            },
          },
        });
      }, PENDING_TOAST_DELAY_MS);

      void (async () => {
        let suggestion: MailCalendarSuggestion | undefined;
        try {
          const result = await apiClient.GET('/api/v1/mail/messages/{id}/calendar-suggestion', {
            signal: controller.signal,
            params: {
              path: { id: messageID },
              query: timezone ? { timezone } : undefined,
            },
          });
          if (!result.error && result.data) {
            suggestion = result.data;
          }
        } catch {
          // Graceful fallback on network error, non-2xx, or timeout.
        } finally {
          window.clearTimeout(timeoutTimer);
          if (activeRequestSeq === seq) {
            activeRequestController = null;
            clearPendingToast();
          }
        }

        // Superseded by a newer click or explicitly cancelled by the user.
        if (activeRequestSeq !== seq || cancelledByUser) {
          return;
        }
        // Aborted by something other than our timeout.
        if (controller.signal.aborted && !timedOut) {
          return;
        }
        // If the user already navigated away from Mail while waiting, do not hijack them back to Calendar.
        if (startedInMail && !(window.location.pathname === '/mail' || window.location.pathname.startsWith('/mail/'))) {
          return;
        }

        const seed = buildMailCalendarSeed(message, suggestion);
        useCreateRegistry.getState().queuePendingCreate('calendar.newEvent', seed);
        void navigate({ to: '/calendar' });
      })();
    },
    [navigate, timezone],
  );
}
