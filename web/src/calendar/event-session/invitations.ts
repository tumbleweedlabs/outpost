import {
  isReceivedInvitation,
  selfAttendeeKey,
  selfEmailSet,
  type AttendeeStatusEntry,
  type EventGuestSummary,
} from '../event-guests';
import type {
  AttendeeParticipation,
  CalendarEventDocument,
  CalendarEventDraftFields,
  CalendarResource,
  CalendarSenderIdentity,
  CalendarSessionReadContext,
  InvitationPlan,
  ReadOnlyGuestList,
  RecurrenceScope,
} from './types';

/** Event fields whose change notifies existing attendees via an update email. */
export const NOTICED_INVITATION_CHANGES = [
  'summary',
  'start',
  'end',
  'timezone',
  'location',
  'conference_url',
  'url',
  'recurrence',
  'attendees',
] as const;

/** Matches the server: the domain is case-insensitive, the mailbox may not be. */
export function attendeeKey(email: string): string {
  const at = email.lastIndexOf('@') + 1;
  return email.slice(0, at) + email.slice(at).toLowerCase();
}

export function splitAddresses(text: string): string[] {
  return text
    .split(/[,;\n]/)
    .map((part) => part.trim())
    .filter(Boolean);
}

export function addAttendees(
  chosen: readonly string[],
  emails: readonly string[],
  excludedSelf: readonly string[] = [],
): string[] {
  const next = [...chosen];
  const seen = new Set(chosen.map(attendeeKey));
  const excludedKeys = new Set(excludedSelf.map(selfAttendeeKey).filter(Boolean));
  for (const email of emails) {
    if (excludedKeys.has(selfAttendeeKey(email))) continue;
    const key = attendeeKey(email);
    if (seen.has(key)) continue;
    seen.add(key);
    next.push(email);
  }
  return next;
}

/**
 * Re-combines editable guest addresses with preserved hidden self ATTENDEE
 * lines for PATCH payloads so stored self RSVPs/parameters are never dropped,
 * preserving the original ATTENDEE order when `originalOrder` is supplied.
 */
export function mergeAttendeesForPatch(
  guests: readonly string[],
  hiddenSelf: readonly string[],
  originalOrder?: readonly string[] | null,
): string[] {
  if (hiddenSelf.length === 0) return addAttendees([], guests);
  const hiddenByKey = new Map<string, string>();
  for (const email of hiddenSelf) {
    const key = selfAttendeeKey(email);
    if (key && !hiddenByKey.has(key)) hiddenByKey.set(key, email);
  }
  const wantedGuests = new Set(guests.map(attendeeKey));
  const merged: string[] = [];
  const seen = new Set<string>();
  const pushUnique = (email: string) => {
    const key = attendeeKey(email);
    if (seen.has(key)) return;
    seen.add(key);
    merged.push(email);
  };
  for (const email of originalOrder ?? []) {
    const selfMatch = hiddenByKey.get(selfAttendeeKey(email));
    if (selfMatch) {
      pushUnique(selfMatch);
    } else if (wantedGuests.has(attendeeKey(email))) {
      pushUnique(email);
    }
  }
  for (const email of hiddenSelf) {
    pushUnique(email);
  }
  for (const email of guests) {
    if (hiddenByKey.has(selfAttendeeKey(email))) continue;
    pushUnique(email);
  }
  return merged;
}

/** Returns only addresses that do not match any known self email case-insensitively. */
export function filterExternalAttendees(
  addresses: readonly string[],
  selfEmails: Iterable<string>,
): string[] {
  const selfKeys = new Set<string>();
  for (const email of selfEmails) {
    const key = selfAttendeeKey(email);
    if (key) selfKeys.add(key);
  }
  if (selfKeys.size === 0) return [...addresses];
  return addresses.filter((email) => !selfKeys.has(selfAttendeeKey(email)));
}

/** Human-readable badge label for an attendee's participation status. */
export function attendeeStatusLabel(status: AttendeeParticipation): string {
  switch (status) {
    case 'accepted':
      return 'Accepted';
    case 'tentative':
      return 'Maybe';
    case 'declined':
      return 'Declined';
    case 'needs_action':
      return 'Pending';
  }
}

/**
 * Computes the read-only guest list for Event details:
 * - Solo Events hide self completely (never falling back to raw attendees).
 * - Sent Invitations hide self and show only external guests.
 * - Received Invitations keep all attendees including self so the User's RSVP
 *   status badge remains visible.
 * - Older servers without `has_guests` / `attendee_statuses` fall back cleanly.
 */
export function resolveReadOnlyGuestList(
  event?: EventGuestSummary,
  fallbackAttendees?: readonly string[] | null,
  extraSelfEmails?: readonly string[],
): ReadOnlyGuestList {
  const received = event ? isReceivedInvitation(event, extraSelfEmails) : false;
  if (event?.attendee_statuses && event.attendee_statuses.length > 0) {
    const filtered: AttendeeStatusEntry[] = received
      ? [...event.attendee_statuses]
      : event.attendee_statuses.filter((entry) => !entry.is_self);
    return filtered.length > 0
      ? {
          kind: 'statuses',
          items: filtered.map((entry) => ({
            ...entry,
            statusLabel: attendeeStatusLabel(entry.status),
          })),
        }
      : { kind: 'none' };
  }
  if (event && event.has_guests === false && !received) {
    return { kind: 'none' };
  }
  if (fallbackAttendees && fallbackAttendees.length > 0) {
    return { kind: 'addresses', items: [...fallbackAttendees] };
  }
  return { kind: 'none' };
}

/**
 * Who an event change emails, by message: new attendees get an invitation,
 * attendees who stay get an update when something they would care about
 * changed, and removed attendees get a cancellation. Deleting the event
 * cancels it for everyone.
 */
export function invitationPlan(
  before: readonly string[],
  after: readonly string[],
  { changed, deleting }: { changed: boolean; deleting: boolean },
): InvitationPlan {
  if (deleting) return { invite: [], update: [], cancel: [...before] };
  const had = new Set(before.map(attendeeKey));
  const has = new Set(after.map(attendeeKey));
  return {
    invite: after.filter((email) => !had.has(attendeeKey(email))),
    update: changed ? after.filter((email) => had.has(attendeeKey(email))) : [],
    cancel: before.filter((email) => !has.has(attendeeKey(email))),
  };
}

export function planIsEmpty(plan: InvitationPlan): boolean {
  return plan.invite.length + plan.update.length + plan.cancel.length === 0;
}

/** Everyone a plan emails: the server sends to these and nobody else. */
export function planRecipients(plan: InvitationPlan): string[] {
  return [...plan.invite, ...plan.update, ...plan.cancel];
}

/** The default From for an invitation: the first primary identity, or the first usable sender. */
export function defaultSender(
  senders: readonly CalendarSenderIdentity[],
): CalendarSenderIdentity | undefined {
  return senders.find((sender) => sender.is_primary) ?? senders[0];
}

export type UsableSendersResolution =
  | { status: 'loading'; senders: undefined }
  | { status: 'failed'; senders: undefined }
  | { status: 'ready'; senders: CalendarSenderIdentity[] };

/** Collects all known self email addresses from the session read context. */
export function collectContextOwnEmails(
  context: Pick<CalendarSessionReadContext, 'ownEmails' | 'identities' | 'senders'>,
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (email: string) => {
    const key = selfAttendeeKey(email);
    if (!key || seen.has(key)) return;
    seen.add(key);
    out.push(email);
  };
  for (const email of context.ownEmails ?? []) push(email);
  for (const identity of context.identities ?? []) push(identity.email);
  for (const sender of context.senders ?? []) push(sender.email);
  return out;
}

/**
 * Resolves usable outbound Sending Identities for an optional event organizer.
 * Never conflates a load error (`sendersFailed: true`) with an empty sender list.
 */
export function resolveUsableSenders(
  context: Pick<
    CalendarSessionReadContext,
    'senders' | 'sendersFailed' | 'accounts' | 'identities'
  >,
  organizer?: string,
): UsableSendersResolution {
  if (context.sendersFailed) {
    return { status: 'failed', senders: undefined };
  }
  let baseSenders: readonly CalendarSenderIdentity[] | undefined;
  if (context.senders !== undefined) {
    baseSenders = context.senders;
  } else if (context.accounts !== undefined && context.identities !== undefined) {
    const sendingAccountIDs = new Set(
      context.accounts
        .filter((account) => account.has_smtp && account.state !== 'reauthorization_required')
        .map((account) => account.id),
    );
    baseSenders = context.identities.filter((identity) =>
      sendingAccountIDs.has(identity.account_id),
    );
  }
  if (baseSenders === undefined) {
    return { status: 'loading', senders: undefined };
  }
  const filtered = organizer
    ? baseSenders.filter((sender) => selfAttendeeKey(sender.email) === selfAttendeeKey(organizer))
    : [...baseSenders];
  return { status: 'ready', senders: filtered };
}

export function isCalendarProviderSynced(
  calendarID: string,
  calendars: readonly CalendarResource[],
): boolean {
  return Boolean(calendars.find((calendar) => calendar.id === calendarID)?.sync_connection_id);
}

/**
 * Evaluates whether a create, edit, or delete action would email attendees,
 * returning the non-empty `InvitationPlan` and resolved sender state, or
 * `undefined` when nobody would be emailed or the event is synced/received.
 */
export function evaluateSaveInvitationAsk({
  action,
  context,
  calendarID,
  draft,
  snapshot,
  scope,
  recurrenceID,
  body,
}: {
  action: 'create' | 'edit' | 'delete';
  context: CalendarSessionReadContext;
  calendarID: string;
  draft?: Pick<CalendarEventDraftFields, 'attendees' | 'attendeeText' | 'hiddenSelfAttendees'>;
  snapshot?: CalendarEventDocument;
  scope?: RecurrenceScope;
  recurrenceID?: string;
  body?: Record<string, unknown>;
}): { plan: InvitationPlan; senders: UsableSendersResolution } | undefined {
  const providerSynced = isCalendarProviderSynced(calendarID, context.calendars);
  if (providerSynced) return undefined;

  const ownEmails = collectContextOwnEmails(context);
  const snapshotIsReceived = snapshot ? isReceivedInvitation(snapshot, ownEmails) : false;
  if (snapshotIsReceived) return undefined;

  const organizer = action === 'create' ? undefined : snapshot?.organizer;
  const senders = resolveUsableSenders(context, organizer);
  if (organizer && senders.status === 'ready' && senders.senders.length === 0) {
    return undefined;
  }

  const scoped = Boolean(snapshot?.recurring && recurrenceID);
  const wholeSeries = Boolean(snapshot?.recurring && (!scoped || scope === 'series'));
  const knownSelf = selfEmailSet(snapshot?.attendee_statuses, [
    ...(draft?.hiddenSelfAttendees ?? []),
    ...ownEmails,
  ]);
  const beforeSource =
    action === 'edit' || action === 'delete'
      ? (!scoped || !wholeSeries) && snapshot?.has_guests === false
        ? []
        : (snapshot?.attendees ?? [])
      : [];
  const before = filterExternalAttendees(beforeSource, knownSelf);
  const after =
    action === 'delete'
      ? before
      : filterExternalAttendees(
          addAttendees(
            draft?.attendees ?? [],
            splitAddresses(draft?.attendeeText ?? ''),
            draft?.hiddenSelfAttendees ?? [],
          ),
          knownSelf,
        );

  const changed =
    action === 'delete'
      ? !wholeSeries
      : Boolean(body && NOTICED_INVITATION_CHANGES.some((key) => key in body));
  const deleting = action === 'delete' && (!snapshot?.recurring || wholeSeries);
  const plan = invitationPlan(before, after, { changed, deleting });
  if (planIsEmpty(plan)) return undefined;

  return { plan, senders };
}

/**
 * Evaluates external guests and organizer for a recurring or non-recurring
 * grid time change against the full loaded event snapshot (and occurrence
 * override details when editing a single occurrence or following tail).
 */
export function evaluateGridTimeChangeInvitation({
  context,
  selection,
  snapshot,
  scope,
}: {
  context: CalendarSessionReadContext;
  selection: Pick<CalendarEventDocument, 'id' | 'calendar_id'> & {
    recurrence_id?: string;
    occurrence_details?: CalendarEventDocument['occurrence_details'];
  };
  snapshot: CalendarEventDocument;
  scope?: RecurrenceScope;
}): {
  isLocalSentInvitation: boolean;
  organizer?: string;
  plan?: InvitationPlan;
  senders: UsableSendersResolution;
} {
  const ownEmails = collectContextOwnEmails(context);
  const providerSynced = isCalendarProviderSynced(snapshot.calendar_id, context.calendars);
  const scoped = Boolean(snapshot.recurring && selection.recurrence_id);
  const wholeSeries = !scoped || scope === 'series';
  const occ = !wholeSeries ? selection.occurrence_details : undefined;
  const effectiveOrganizer = occ?.organizer ?? snapshot.organizer;
  const senders = resolveUsableSenders(context, effectiveOrganizer);

  const rawAttendees =
    occ?.attendees !== undefined
      ? (occ.attendees ?? [])
      : (!scoped || !wholeSeries) && snapshot.has_guests === false
        ? []
        : (snapshot.attendees ?? []);
  const receivedCheck: EventGuestSummary = {
    has_guests: occ?.attendees !== undefined ? undefined : snapshot.has_guests,
    participation: snapshot.participation,
    organizer: effectiveOrganizer,
    attendees: rawAttendees,
    attendee_statuses: snapshot.attendee_statuses,
  };
  const received = isReceivedInvitation(receivedCheck, ownEmails);
  if (providerSynced || received) {
    return { isLocalSentInvitation: false, organizer: effectiveOrganizer, senders };
  }

  const knownSelf = selfEmailSet(snapshot.attendee_statuses, ownEmails);
  const externalGuests = filterExternalAttendees(rawAttendees, knownSelf);
  if (externalGuests.length === 0) {
    return { isLocalSentInvitation: false, organizer: effectiveOrganizer, senders };
  }

  const plan = invitationPlan(externalGuests, externalGuests, { changed: true, deleting: false });
  if (planIsEmpty(plan)) {
    return { isLocalSentInvitation: false, organizer: effectiveOrganizer, senders };
  }
  return { isLocalSentInvitation: true, organizer: effectiveOrganizer, plan, senders };
}
