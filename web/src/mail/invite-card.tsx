import { CalendarCheck, CalendarDays, CalendarX2, Link2, MapPin, ShieldAlert, TriangleAlert, User } from 'lucide-react';
import { useId, useMemo } from 'react';
import type { components } from '../api/schema';
import { EventUrlText, JoinMeetingButton, LinkedText } from '../calendar/event-links';
import { findMeetingLink, safeHttpURL } from '../calendar/links';
import {
  formatMediumDate,
  formatTime,
  resolveTimeZone,
  toDayKey,
  useDateTimePreferences,
  type DateTimePrefsInput,
} from '../lib/date-time';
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
export function formatInvitationTime(
  start: string,
  end: string,
  allDay: boolean,
  zone?: string,
  prefs?: DateTimePrefsInput,
): string {
  const effectivePrefs: DateTimePrefsInput = zone ? { ...prefs, timezone: zone } : (prefs ?? {});
  if (allDay) {
    const startDay = start.slice(0, 10);
    const endDay = end ? end.slice(0, 10) : '';
    const last = endDay
      ? new Date(Date.parse(endDay + 'T00:00:00Z') - 86_400_000).toISOString().slice(0, 10)
      : startDay;
    const startText = formatMediumDate(startDay, effectivePrefs);
    return last > startDay
      ? `${startText} – ${formatMediumDate(last, effectivePrefs)} · All day`
      : `${startText} · All day`;
  }
  // A floating time (no Z or offset) stays unshifted in date-time.ts;
  // an instant with Z/offset is projected into effectivePrefs.timezone.
  const startDate = formatMediumDate(start, effectivePrefs);
  const startTime = formatTime(start, effectivePrefs);
  if (!end) return `${startDate} · ${startTime}`;
  const endDate = formatMediumDate(end, effectivePrefs);
  const endTime = formatTime(end, effectivePrefs);
  const sameDay = toDayKey(start, effectivePrefs) === toDayKey(end, effectivePrefs);
  return sameDay
    ? `${startDate} · ${startTime} – ${endTime}`
    : `${startDate} ${startTime} – ${endDate} ${endTime}`;
}

function partyLabel(party: { name?: string; address: string }) {
  return party.name ? `${party.name} <${party.address}>` : party.address;
}

function applyLabel(invitation: InvitationView) {
  if (invitation.method === 'cancel') return 'Remove from Calendar';
  if (invitation.method === 'reply') return 'Update guest list';
  return 'Update event';
}

export function InviteCard({
  invitation,
  userID,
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
  userID?: string;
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
  const dateTimePrefs = useDateTimePreferences(userID);
  const effectivePrefs = useMemo(
    () => (timezone ? { ...dateTimePrefs, timezone: resolveTimeZone(timezone, dateTimePrefs.timezone) } : dateTimePrefs),
    [dateTimePrefs, timezone],
  );
  const { method } = invitation;
  const cancelled = method === 'cancel';
  const when = formatInvitationTime(invitation.start, invitation.end, invitation.all_day, effectivePrefs.timezone, effectivePrefs);
  const join = cancelled ? undefined : findMeetingLink(invitation);
  const urlHref = safeHttpURL(invitation.url);
  const showUrl = Boolean(invitation.url) && (!join || urlHref !== join.href);
  const clashes = invitation.clashes ?? [];
  const changes = invitation.changes ?? [];
  // A new invitation answered by email is saved in a local Calendar first.
  const choosing = method === 'request' && !invitation.saved && invitation.can_reply;
  const noCalendar = choosing && calendars.length === 0;
  const canAnswer = invitation.can_reply && !noCalendar;
  const kind = cancelled
    ? 'Cancelled event'
    : method === 'reply'
      ? 'Answer to your invitation'
      : invitation.state === 'newer' && invitation.saved
        ? 'Updated invitation'
        : 'Invitation';

  return (
    <section className="mail-invite-card" aria-labelledby={id} data-method={method} data-testid="mail-invite-card">
      <header className="mail-invite-header">
        {cancelled ? <CalendarX2 size={18} aria-hidden="true" /> : <CalendarDays size={18} aria-hidden="true" />}
        <div className="mail-invite-title">
          <p className="mail-invite-kind">{kind}</p>
          <h3 id={id}>{invitation.summary || '(No title)'}</h3>
        </div>
      </header>
      {invitation.replier && (
        <p className="mail-invite-reply">
          {partyLabel(invitation.replier)} {replyVerbs[invitation.replier.status ?? ''] ?? 'answered'} this event.
        </p>
      )}
      <dl className="mail-invite-details">
        <dt>When</dt>
        <dd>
          <time dateTime={invitation.start}>{when}</time>
          {invitation.recurrence_summary && <span className="muted"> · {invitation.recurrence_summary}</span>}
          {invitation.occurrence && <span className="muted"> · One occurrence</span>}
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
              .map((c) => `${c.summary || '(No title)'} (${formatInvitationTime(c.start, c.end, c.all_day, effectivePrefs.timezone, effectivePrefs)})`)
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
      {invitation.can_apply && (
        <div className="mail-invite-actions">
          <button
            type="button"
            className="secondary-button"
            aria-disabled={pending || undefined}
            onClick={() => {
              if (!pending) onApply?.();
            }}
          >
            {applyLabel(invitation)}
          </button>
        </div>
      )}
      {method === 'request' && (
        <div className="mail-invite-respond">
          {choosing && calendars.length > 0 && (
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
                aria-disabled={pending || !canAnswer || undefined}
                onClick={() => {
                  if (!pending && canAnswer && invitation.status !== status) onRespond?.(status);
                }}
              >
                {label}
              </button>
            ))}
          </div>
          {!invitation.can_reply && invitation.reply_blocked_reason && (
            <p className="mail-invite-note muted">{invitation.reply_blocked_reason}</p>
          )}
          {noCalendar && (
            <p className="mail-invite-note muted">
              Add a Calendar that isn’t synced or read-only to save email invitations and answer them.
            </p>
          )}
          {invitation.saved?.synced && invitation.can_reply && (
            <p className="mail-invite-note muted">Your answer goes through your synced Calendar.</p>
          )}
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
