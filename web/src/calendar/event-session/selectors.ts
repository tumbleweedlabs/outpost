import { isReceivedInvitation, selfEmailSet } from '../event-guests';
import {
  addAttendees,
  collectContextOwnEmails,
  defaultSender,
  filterExternalAttendees,
  isCalendarProviderSynced,
  resolveReadOnlyGuestList,
  resolveUsableSenders,
  splitAddresses,
} from './invitations';
import {
  canNotifyOnLocalDecline,
  isCalendarEventReadOnly,
  isStaleOccurrenceSelection,
  needsRecurringResponseScope,
} from './rules';
import type { CalendarEventSessionState, CalendarSenderIdentity, ReadOnlyGuestList } from './types';

export interface InviteViewInfo {
  usableSenders?: CalendarSenderIdentity[];
  chosenSender: string;
  loading: boolean;
  loadFailed: boolean;
}

export interface DeclineCapabilities {
  canNotify: boolean;
  disabledReason?: string;
  isCalDAVSynced: boolean;
  showFollowingTasks: boolean;
  followingTaskCount: number;
}

export interface DetailsRSVPInfo {
  showInvitationResponse: boolean;
  asksScope: boolean;
  showCounterForm: boolean;
}

/**
 * Computes the read-only guest list for the active `details` mode:
 * hides self on solo Events and Sent Invitations while preserving self
 * (with RSVP status badge label) on Received Invitations.
 */
export function selectDetailsGuestList(state: CalendarEventSessionState): ReadOnlyGuestList {
  if (state.active.kind !== 'details') return { kind: 'none' };
  const ownEmails = collectContextOwnEmails(state.context);
  const { selection, snapshot } = state.active;
  const shown =
    selection.occurrence_details && snapshot && selection.etag === snapshot.etag
      ? { ...selection, ...selection.occurrence_details }
      : snapshot;
  return resolveReadOnlyGuestList(snapshot ?? selection, shown?.attendees, ownEmails);
}

/**
 * True when the full event editor should show the "No Mail Account can send mail,
 * so attendees won't be emailed" notice.
 */
export function selectEditorNoSenderNotice(state: CalendarEventSessionState): boolean {
  if (state.active.kind !== 'editor') return false;
  const { active, context } = state;
  if (active.variant !== 'create' && active.variant !== 'edit') return false;
  const providerSynced = isCalendarProviderSynced(active.fields.calendar_id, context.calendars);
  if (providerSynced) return false;

  const ownEmails = collectContextOwnEmails(context);
  const snapshotIsReceived = active.snapshot
    ? isReceivedInvitation(active.snapshot, ownEmails)
    : false;
  if (snapshotIsReceived) return false;

  const organizer = active.variant === 'create' ? undefined : active.snapshot?.organizer;
  const resolved = resolveUsableSenders(context, organizer);
  if (resolved.status !== 'ready' || resolved.senders.length > 0) return false;
  if (organizer) return false;

  const selfKeys = selfEmailSet(active.snapshot?.attendee_statuses, [
    ...active.fields.hiddenSelfAttendees,
    ...ownEmails,
  ]);
  const externalGuests = filterExternalAttendees(
    addAttendees(
      active.fields.attendees,
      splitAddresses(active.fields.attendeeText),
      active.fields.hiddenSelfAttendees,
    ),
    selfKeys,
  );
  return externalGuests.length > 0;
}

/** Computes usable Sending Identities and resolved chosen sender for the active `invite` step. */
export function selectInviteViewInfo(state: CalendarEventSessionState): InviteViewInfo | null {
  if (state.active.kind !== 'invite') return null;
  const { active, context } = state;
  const organizer =
    active.from === 'create' ? undefined : (active.organizer ?? active.snapshot?.organizer);
  const resolved = resolveUsableSenders(context, organizer);
  if (resolved.status === 'failed') {
    return { usableSenders: undefined, chosenSender: '', loading: false, loadFailed: true };
  }
  if (resolved.status === 'loading') {
    return { usableSenders: undefined, chosenSender: '', loading: true, loadFailed: false };
  }
  const chosenSender = resolved.senders.some((s) => s.id === active.senderID)
    ? active.senderID
    : (defaultSender(resolved.senders)?.id ?? '');
  return {
    usableSenders: resolved.senders,
    chosenSender,
    loading: false,
    loadFailed: false,
  };
}

/** Computes notify capability, CalDAV note flag, and following-task prompt flags for `decline`. */
export function selectDeclineCapabilities(
  state: CalendarEventSessionState,
): DeclineCapabilities | null {
  if (state.active.kind !== 'decline') return null;
  const { active, context } = state;
  const calendar = context.calendars.find((cal) => cal.id === active.snapshot.calendar_id);
  const providerSynced = Boolean(calendar?.sync_connection_id);
  const syncKind = calendar?.sync_connection_id
    ? context.syncConnections?.find((conn) => conn.id === calendar.sync_connection_id)?.kind
    : undefined;
  const notifyCap = canNotifyOnLocalDecline({
    providerSynced,
    attendeeStatuses: active.snapshot.attendee_statuses,
    accounts: context.accounts,
    identities: context.identities,
    counterBlockedReason: active.snapshot.counter_blocked_reason,
  });
  const followingTaskCount = active.snapshot.following_task_count ?? 0;
  const showFollowingTasks =
    active.origin === 'delete' &&
    followingTaskCount > 0 &&
    (!active.snapshot.recurring || active.scope === 'series');
  return {
    canNotify: notifyCap.canNotify,
    disabledReason: notifyCap.disabledReason,
    isCalDAVSynced: syncKind === 'caldav',
    showFollowingTasks,
    followingTaskCount,
  };
}

/** Computes Received Invitation RSVP & Propose-new-time display flags for `details`. */
export function selectDetailsRSVPInfo(state: CalendarEventSessionState): DetailsRSVPInfo | null {
  if (state.active.kind !== 'details') return null;
  const { active, context } = state;
  const { snapshot, selection } = active;
  if (!snapshot) {
    return { showInvitationResponse: false, asksScope: false, showCounterForm: false };
  }
  const ownEmails = collectContextOwnEmails(context);
  const readOnly = isCalendarEventReadOnly(snapshot.calendar_id, context.calendars);
  const stale = isStaleOccurrenceSelection(selection, snapshot);
  const showInvitationResponse = isReceivedInvitation(snapshot, ownEmails) && !readOnly && !stale;
  const asksScope = needsRecurringResponseScope(snapshot, selection.recurrence_id);
  const showCounterForm = Boolean(
    showInvitationResponse && active.proposingCounter && snapshot.can_counter,
  );
  return { showInvitationResponse, asksScope, showCounterForm };
}
