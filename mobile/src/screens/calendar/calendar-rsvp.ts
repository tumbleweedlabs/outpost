import {
  isReceivedInvitation,
  selfAttendeeKey,
  type AttendeeStatusEntry,
  type EventGuestSummary,
} from './calendar-event-guests';
import type {
  CalendarEventEditScope,
  CalendarLocalSmtpAccountSummary,
  CalendarLocalSmtpIdentitySummary,
  CalendarLocalSmtpStatus,
} from './calendar-queries';

export {
  calendarRestoreRsvpToastId,
  dismissCalendarRestoreRsvpToast,
  handleCalendarTrashRestoreResult,
  type HandleCalendarTrashRestoreOptions,
} from '@/calendar-primitives';

/**
 * True when an already-declined non-recurring Received Invitation has no
 * following Tasks and should move straight to Calendar Trash on Delete without
 * re-prompting to decline (Spec #1426).
 */
export function canDeleteAlreadyDeclinedImmediately(
  event: EventGuestSummary & {
    readonly recurring?: boolean;
    readonly following_task_count?: number;
  },
  extraSelfEmails?: readonly string[],
): boolean {
  return (
    !event.recurring &&
    isReceivedInvitation(event, extraSelfEmails) &&
    event.participation === 'declined' &&
    !(event.following_task_count && event.following_task_count > 0)
  );
}

/**
 * Scope-aware check for whether deleting a Received Invitation requires the
 * Outlook-style decline prompt (matching Web's `needsDeclinePromptForScope`):
 * - For a recurring occurrence where `"All events"` (`scope === 'series'`) is
 *   selected, checks `seriesParticipation` (prompting if non-declined or unknown).
 * - Otherwise checks `event.participation !== 'declined'`.
 */
export function needsDeclinePromptForScope(
  event: EventGuestSummary,
  options: {
    readonly scoped?: boolean;
    readonly scope?: CalendarEventEditScope;
    readonly seriesParticipation?: string;
    readonly extraSelfEmails?: readonly string[];
  } = {},
): boolean {
  if (!isReceivedInvitation(event, options.extraSelfEmails)) {
    return false;
  }
  if (options.scoped && options.scope === 'series') {
    return options.seriesParticipation !== 'declined';
  }
  return event.participation !== 'declined';
}

export interface LocalDeclineNotifyCapability {
  readonly canNotify: boolean;
  readonly disabledReason?: string;
}

/**
 * Checks whether a local emailed Received Invitation has an outbound SMTP Mail
 * Account capable of emailing the organizer a decline reply (aligned with Web's
 * `canNotifyOnLocalDecline`):
 * - Synced calendars notify through their provider and always allow notify choices.
 * - Prioritizes server `counter_blocked_reason` (`"Set up sending for ..."` or
 *   `"Reconnect ..."`) first so a second Mail Account sharing the same address
 *   never overrides a missing-SMTP guard.
 * - Matches self emails across both Mail Accounts and Sending Identities (aliases).
 * - Blocks ONLY when `has_smtp` is false or `state === 'reauthorization_required'`
 *   (not `pending` or transient error states).
 */
export function canNotifyOnLocalDecline(options: {
  readonly providerSynced: boolean;
  readonly attendeeStatuses?: readonly AttendeeStatusEntry[] | null;
  readonly selfEmails?: readonly string[];
  readonly smtpStatus?: CalendarLocalSmtpStatus | null;
  readonly identities?: readonly CalendarLocalSmtpIdentitySummary[];
  readonly counterBlockedReason?: string | null;
}): LocalDeclineNotifyCapability {
  if (options.providerSynced) {
    return { canNotify: true };
  }

  const counterReason = options.counterBlockedReason?.trim() ?? '';
  if (/^Set up sending for /i.test(counterReason) || /^Reconnect /i.test(counterReason)) {
    const normalized = counterReason.replace(
      /to propose a new time\.?$/i,
      'to notify the organizer.',
    );
    return {
      canNotify: false,
      disabledReason: `${normalized} You can still decline without notifying to move this event to Trash.`,
    };
  }

  const smtpStatus = options.smtpStatus;
  if (!smtpStatus || !smtpStatus.checked) {
    return { canNotify: true };
  }

  const accounts = smtpStatus.accounts;
  const identities = options.identities ?? smtpStatus.identities ?? [];
  const selfKeys = new Set<string>();
  for (const entry of options.attendeeStatuses ?? []) {
    if (entry.is_self) {
      const key = selfAttendeeKey(entry.email);
      if (key) selfKeys.add(key);
    }
  }
  if (selfKeys.size === 0) {
    for (const email of options.selfEmails ?? []) {
      const key = selfAttendeeKey(email);
      if (key) selfKeys.add(key);
    }
  }

  if (selfKeys.size > 0) {
    const accountById = new Map(accounts.map((acc) => [acc.id, acc]));
    const matchedAccounts: CalendarLocalSmtpAccountSummary[] = [];
    const seen = new Set<string>();
    const pushAccount = (acc: CalendarLocalSmtpAccountSummary | undefined) => {
      if (!acc || seen.has(acc.id)) return;
      seen.add(acc.id);
      matchedAccounts.push(acc);
    };
    for (const identity of identities) {
      if (selfKeys.has(selfAttendeeKey(identity.email))) {
        pushAccount(accountById.get(identity.account_id));
      }
    }
    for (const acc of accounts) {
      if (selfKeys.has(selfAttendeeKey(acc.email))) {
        pushAccount(acc);
      }
    }

    if (matchedAccounts.length > 0) {
      const canSendMatched = matchedAccounts.some(
        (acc) => acc.has_smtp && acc.state !== 'reauthorization_required',
      );
      if (!canSendMatched) {
        const primary = matchedAccounts[0]!;
        if (!primary.has_smtp) {
          return {
            canNotify: false,
            disabledReason: `Set up sending for ${primary.email} in Mail settings to notify the organizer. You can still decline without notifying to move this event to Trash.`,
          };
        }
        return {
          canNotify: false,
          disabledReason: `Reconnect ${primary.email} in Mail settings to notify the organizer. You can still decline without notifying to move this event to Trash.`,
        };
      }
      return { canNotify: true };
    }
  }

  const hasAnySmtp = accounts.some(
    (acc) => acc.has_smtp && acc.state !== 'reauthorization_required',
  );
  if (!hasAnySmtp) {
    return {
      canNotify: false,
      disabledReason:
        'No outbound SMTP Mail Account is configured to notify the organizer. You can still decline without notifying to move this event to Trash.',
    };
  }

  return { canNotify: true };
}

/**
 * Convenience boolean wrapper around `canNotifyOnLocalDecline` for callers that
 * only need a disabled flag.
 */
export function isLocalInviteSmtpUnavailable(
  smtpStatus: CalendarLocalSmtpStatus | null | undefined,
  selfEmails: readonly string[],
): boolean {
  return !canNotifyOnLocalDecline({
    providerSynced: false,
    selfEmails,
    smtpStatus,
  }).canNotify;
}
