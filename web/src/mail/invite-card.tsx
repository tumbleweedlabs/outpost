import { CalendarCheck, CalendarDays, CalendarX2, Link2, MapPin, ShieldAlert, TriangleAlert, User } from 'lucide-react';
import { useId, useMemo } from 'react';
import type { components } from '../api/schema';
import { preferredCalendarClock } from '../calendar/dates';
import { EventUrlText, JoinMeetingButton, LinkedText } from '../calendar/event-links';
import { findMeetingLink, safeHttpURL } from '../calendar/links';
import './invite-card.css';

/** What the invite card shows, as the invitation API returns it. */
export type InvitationView = components['schemas']['MailInvitation'];

export type Answer = 'accepted' | 'tentative' | 'declined';

/** A local, writable Calendar a new invitation can be saved in. */
export interface InviteCalendarChoice {
  id: string;
  name: string;
}

const answers: { status: Answer; label: string }[] = [
  { status: 'accepted', label: 'Accept' },
  { status: 'tentative', label: 'Maybe' },
  { status: 'declined', label: 'Decline' },
];

const replyVerbs: Record<string, string> = {
  accepted: 'accepted',
  tentative: 'said maybe to',
  declined: 'declined',
  needs_action: 'has not answered',
};

/** Shows a time range in the User's time zone. All-day ends are exclusive. */
export function formatInvitationTime(start: string, end: string, allDay: boolean, zone: string) {
  if (allDay) {
    const day = (value: string) =>
      new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeZone: 'UTC' }).format(new Date(value + 'T00:00:00Z'));
    const last = end ? new Date(Date.parse(end + 'T00:00:00Z') - 86_400_000).toISOString().slice(0, 10) : start;
    return last > start ? `${day(start)} – ${day(last)} · All day` : `${day(start)} · All day`;
  }
  // A floating time, or one in a zone the server doesn't know, has no offset:
  // show it as written, as Calendar does.
  const wall = !/(Z|[+-]\d\d:\d\d)$/.test(start);
  const shownZone = wall ? 'UTC' : zone;
  const instant = (value: string) => new Date(wall ? value + 'Z' : value);
  const at = instant(start);
  const until = end ? instant(end) : null;
  const date = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeZone: shownZone });
  const time = new Intl.DateTimeFormat(undefined, { timeStyle: 'short', timeZone: shownZone });
  if (!until) return `${date.format(at)} · ${time.format(at)}`;
  const sameDay = date.format(at) === date.format(until);
  return sameDay
    ? `${date.format(at)} · ${time.format(at)} – ${time.format(until)}`
    : `${date.format(at)} ${time.format(at)} – ${date.format(until)} ${time.format(until)}`;
}

function partyLabel(party: { name?: string; address: string }) {
  return party.name ? `${party.name} <${party.address}>` : party.address;
}

export interface InviteCardState {
  kind: string;
  choosing: boolean;
  noCalendar: boolean;
  canAnswer: boolean;
  canApply: boolean;
  applyLabel: string;
  occurrenceIndicator: boolean;
  responseNote?: string;
}

/** Derives UI state, action availability, and guidance copy for a Mail invitation card. */
export function getInviteCardState(
  invitation: InvitationView,
  calendars: readonly InviteCalendarChoice[] = [],
): InviteCardState {
  const { method } = invitation;
  const cancelled = method === 'cancel';
  const choosing = method === 'request' && !invitation.saved && invitation.can_reply;
  const noCalendar = choosing && calendars.length === 0;
  const canAnswer = method === 'request' && invitation.can_reply && !noCalendar;
  const kind = cancelled
    ? 'Cancelled event'
    : method === 'reply'
      ? 'Answer to your invitation'
      : invitation.state === 'newer' && invitation.saved
        ? 'Updated invitation'
        : 'Invitation';
  const applyLabel = cancelled
    ? 'Remove from Calendar'
    : method === 'reply'
      ? 'Update guest list'
      : 'Update event';

  let responseNote: string | undefined;
  if (method === 'request') {
    if (!invitation.can_reply && invitation.reply_blocked_reason) {
      responseNote = invitation.reply_blocked_reason;
    } else if (noCalendar) {
      responseNote = 'Add a Calendar that isn’t synced or read-only to save email invitations and answer them.';
    } else if (invitation.saved?.synced && invitation.can_reply) {
      responseNote = invitation.occurrence
        ? 'Your answer for this occurrence goes through your synced Calendar.'
        : 'Your answer goes through your synced Calendar.';
    } else if (invitation.occurrence && canAnswer) {
      responseNote = 'Your answer applies to this occurrence only.';
    }
  }

  return {
    kind,
    choosing,
    noCalendar,
    canAnswer,
    canApply: invitation.can_apply,
    applyLabel,
    occurrenceIndicator: invitation.occurrence,
    responseNote,
  };
}

export function InviteCard({
  invitation,
  timezone,
  calendars = [],
  calendarID = '',
  onCalendarChange,
  pending = false,
  error,
  onRespond,
  onApply,
}: {
  invitation: InvitationView;
  timezone?: string;
  /** Calendars a new invitation can be saved in. */
  calendars?: InviteCalendarChoice[];
  calendarID?: string;
  onCalendarChange?: (id: string) => void;
  pending?: boolean;
  error?: string;
  onRespond?: (status: Answer) => void;
  onApply?: () => void;
}) {
  const id = useId();
  const zone = useMemo(
    () => preferredCalendarClock(timezone, Intl.DateTimeFormat().resolvedOptions().timeZone).zone,
    [timezone],
  );
  const { method } = invitation;
  const cancelled = method === 'cancel';
  const when = formatInvitationTime(invitation.start, invitation.end, invitation.all_day, zone);
  const join = cancelled ? undefined : findMeetingLink(invitation);
  const urlHref = safeHttpURL(invitation.url);
  const showUrl = Boolean(invitation.url) && (!join || urlHref !== join.href);
  const clashes = invitation.clashes ?? [];
  const changes = invitation.changes ?? [];
  const state = getInviteCardState(invitation, calendars);

  return (
    <section
      className="mail-invite-card"
      aria-labelledby={id}
      data-method={method}
      data-occurrence={state.occurrenceIndicator ? 'true' : undefined}
      data-testid="mail-invite-card"
    >
      <header className="mail-invite-header">
        {cancelled ? <CalendarX2 size={18} aria-hidden="true" /> : <CalendarDays size={18} aria-hidden="true" />}
        <div className="mail-invite-title">
          <div className="mail-invite-kind-row">
            <p className="mail-invite-kind">{state.kind}</p>
            {state.occurrenceIndicator && (
              <span className="mail-invite-occurrence" data-testid="mail-invite-occurrence-badge">
                One occurrence
              </span>
            )}
          </div>
          <h3 id={id}>{invitation.summary || '(No title)'}</h3>
        </div>
      </header>
      {invitation.replier && (
        <p className="mail-invite-reply">
          {partyLabel(invitation.replier)} {replyVerbs[invitation.replier.status ?? ''] ?? 'answered'}{' '}
          {invitation.occurrence ? 'one occurrence of this event.' : 'this event.'}
        </p>
      )}
      <dl className="mail-invite-details">
        <dt>When</dt>
        <dd>
          <time dateTime={invitation.start}>{when}</time>
          {invitation.recurrence_summary && <span className="muted"> · {invitation.recurrence_summary}</span>}
        </dd>
        {invitation.location && (
          <>
            <dt>
              <MapPin size={14} aria-hidden="true" />
              <span className="sr-only">Where</span>
            </dt>
            <dd><LinkedText text={invitation.location} /></dd>
          </>
        )}
        {showUrl && invitation.url && (
          <>
            <dt>
              <Link2 size={14} aria-hidden="true" />
              <span className="sr-only">Link</span>
            </dt>
            <dd><EventUrlText value={invitation.url} /></dd>
          </>
        )}
        {invitation.organizer.address && (
          <>
            <dt>
              <User size={14} aria-hidden="true" />
              <span className="sr-only">Organizer</span>
            </dt>
            <dd>{partyLabel(invitation.organizer)}</dd>
          </>
        )}
      </dl>
      {join && (
        <div className="mail-invite-join">
          <JoinMeetingButton href={join.href} />
        </div>
      )}
      {invitation.description && (
        <p className="mail-invite-description"><LinkedText text={invitation.description} /></p>
      )}
      {clashes.length > 0 && (
        <p className="mail-invite-clash">
          <TriangleAlert size={14} aria-hidden="true" />
          <span>
            Clashes with{' '}
            {clashes
              .map((c) => `${c.summary || '(No title)'} (${formatInvitationTime(c.start, c.end, c.all_day, zone)})`)
              .join(', ')}
          </span>
        </p>
      )}
      {changes.length > 0 && (
        <div className="mail-invite-changes">
          <p>What changed</p>
          <ul aria-label="What changed">
            {changes.map((c) => (
              <li key={c.field}>
                <span className="mail-invite-change-label">{c.label}:</span> <del>{c.local || 'None'}</del>{' '}
                <ins>{c.remote || 'None'}</ins>
              </li>
            ))}
          </ul>
        </div>
      )}
      {!invitation.trusted && method !== 'request' && (
        <p className="mail-invite-warning">
          <ShieldAlert size={14} aria-hidden="true" />
          <span>This message isn’t from the event’s organizer, so it can’t change your Calendar.</span>
        </p>
      )}
      {!invitation.trusted && method === 'request' && invitation.state === 'newer' && invitation.saved && (
        <p className="mail-invite-warning">
          <ShieldAlert size={14} aria-hidden="true" />
          <span>This update isn’t from the event’s organizer. Answering keeps the event as it is in your Calendar.</span>
        </p>
      )}
      {invitation.saved && method === 'request' && invitation.state !== 'newer' && (
        <p className="mail-invite-saved muted">
          <CalendarCheck size={14} aria-hidden="true" />
          <span>
            {invitation.state === 'outdated' ? 'Your Calendar has a newer version of this event.' : 'In your Calendar.'}
          </span>
        </p>
      )}
      {state.canApply && (
        <div className="mail-invite-actions">
          <button
            type="button"
            className="secondary-button"
            aria-disabled={pending || undefined}
            onClick={() => {
              if (!pending) onApply?.();
            }}
          >
            {state.applyLabel}
          </button>
        </div>
      )}
      {method === 'request' && (
        <div className="mail-invite-respond">
          {state.choosing && calendars.length > 0 && (
            <label className="mail-invite-calendar">
              <span>Save to</span>
              <select
                value={calendarID}
                disabled={pending}
                onChange={(event) => onCalendarChange?.(event.currentTarget.value)}
              >
                {calendars.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </select>
            </label>
          )}
          <div role="group" aria-label="Your answer" className="mail-invite-actions">
            {answers.map(({ status, label }) => (
              <button
                key={status}
                type="button"
                className="secondary-button"
                aria-pressed={invitation.status === status}
                aria-disabled={pending || !state.canAnswer || undefined}
                onClick={() => {
                  if (!pending && state.canAnswer && (!invitation.saved || invitation.status !== status)) {
                    onRespond?.(status);
                  }
                }}
              >
                {label}
              </button>
            ))}
          </div>
          {state.responseNote && <p className="mail-invite-note muted">{state.responseNote}</p>}
        </div>
      )}
      {error && (
        <p className="mail-invite-note inline-error" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}
