/**
 * Shared Calendar & Mail RSVP v2 display helpers (Spec #1426 / ADR-0038).
 *
 * Lives in `calendar-primitives` so both Calendar Event Detail and Email
 * `InviteCard` reuse one source of truth with zero circular imports.
 */

export type RsvpResponseStatus = 'accepted' | 'tentative' | 'declined';
export type RsvpParticipationStatus = RsvpResponseStatus | 'needs_action' | '' | null | undefined;

/** Maximum Unicode character length allowed for an optional decline note (matches Go server limit). */
export const MAX_DECLINE_NOTE_LENGTH = 2_000;

/** Canonical visible RSVP button labels across Calendar, Mail, and Restore toast (ADR-0038). */
export const RSVP_CHOICE_BUTTONS: readonly {
  readonly status: RsvpResponseStatus;
  readonly label: string;
}[] = [
  { status: 'accepted', label: 'Accept' },
  { status: 'tentative', label: 'Maybe' },
  { status: 'declined', label: 'Decline' },
] as const;

/** True when the user has already answered an invitation (collapses behind `Edit RSVP`). */
export function isAnsweredParticipation(
  status: RsvpParticipationStatus,
): status is RsvpResponseStatus {
  return status === 'accepted' || status === 'tentative' || status === 'declined';
}

/** Compact status label displayed beside `Edit RSVP` for answered invitations. */
export function formatRsvpStatusLabel(status: RsvpParticipationStatus): string | null {
  switch (status) {
    case 'accepted':
      return "You're going";
    case 'tentative':
      return 'Maybe';
    case 'declined':
      return 'You declined';
    default:
      return null;
  }
}

/**
 * Detects the backend's no-SMTP `reply_blocked_reason` string on local emailed
 * invitations so the UI can keep "Decline without notifying" enabled while
 * disabling notify choices with an explanation.
 */
export function isNoSmtpReplyBlockedReason(reason?: string | null): boolean {
  const trimmed = reason?.trim().toLowerCase() ?? '';
  if (!trimmed) return false;
  return (
    trimmed.includes('set up sending') ||
    trimmed.includes('smtp') ||
    trimmed.includes('mail settings to answer invitations')
  );
}

/** True when a Calendar sync connection uses CalDAV (where RFC 6638 Schedule-Reply: F is advisory). */
export function isCalDavSyncConnection(
  connection?: { readonly kind?: string | null } | null,
): boolean {
  return connection?.kind === 'caldav';
}

/** Counts Unicode code points (matching Go `utf8.RuneCountInString` and server validation). */
export function countUnicodeChars(text: string): number {
  return [...text].length;
}
