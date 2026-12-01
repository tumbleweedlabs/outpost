import { CalendarDays, CalendarX2, MapPin, TriangleAlert, User } from 'lucide-react';
import { useId, useMemo } from 'react';
import { preferredCalendarClock } from '../calendar/dates';
import './invite-card.css';

/** What the invite card shows. Placeholder until the invitation API lands. */
export interface InvitationView {
  method: 'request' | 'cancel' | 'reply';
  summary: string;
  start: string;
  end: string;
  all_day: boolean;
  source_zone?: string;
  location?: string;
  recurrence_summary?: string;
  organizer?: { name?: string; address: string };
  status: 'needs_action' | 'accepted' | 'tentative' | 'declined' | '';
  clashes: { summary: string; start: string; end: string; all_day: boolean }[];
  can_reply: boolean;
  reply_blocked_reason?: string;
}

type Answer = 'accepted' | 'tentative' | 'declined';

const answers: { status: Answer; label: string }[] = [
  { status: 'accepted', label: 'Accept' },
  { status: 'tentative', label: 'Maybe' },
  { status: 'declined', label: 'Decline' },
];

/** Shows a time range in the User's time zone. All-day ends are exclusive. */
export function formatInvitationTime(start: string, end: string, allDay: boolean, zone: string) {
  if (allDay) {
    const day = (value: string) =>
      new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeZone: 'UTC' }).format(new Date(value + 'T00:00:00Z'));
    const last = end ? new Date(Date.parse(end + 'T00:00:00Z') - 86_400_000).toISOString().slice(0, 10) : start;
    return last > start ? `${day(start)} – ${day(last)} · All day` : `${day(start)} · All day`;
  }
  const at = new Date(start);
  const until = end ? new Date(end) : null;
  const date = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeZone: zone });
  const time = new Intl.DateTimeFormat(undefined, { timeStyle: 'short', timeZone: zone });
  if (!until) return `${date.format(at)} · ${time.format(at)}`;
  const sameDay = date.format(at) === date.format(until);
  return sameDay
    ? `${date.format(at)} · ${time.format(at)} – ${time.format(until)}`
    : `${date.format(at)} ${time.format(at)} – ${date.format(until)} ${time.format(until)}`;
}

export function InviteCard({
  invitation,
  timezone,
  pending = false,
  onRespond,
}: {
  invitation: InvitationView;
  timezone?: string;
  pending?: boolean;
  onRespond?: (status: Answer) => void;
}) {
  const id = useId();
  const zone = useMemo(
    () => preferredCalendarClock(timezone, Intl.DateTimeFormat().resolvedOptions().timeZone).zone,
    [timezone],
  );
  const cancelled = invitation.method === 'cancel';
  const when = formatInvitationTime(invitation.start, invitation.end, invitation.all_day, zone);
  return (
    <section className="mail-invite-card" aria-labelledby={id} data-method={invitation.method}>
      <header className="mail-invite-header">
        {cancelled ? <CalendarX2 size={18} aria-hidden="true" /> : <CalendarDays size={18} aria-hidden="true" />}
        <div className="mail-invite-title">
          <p className="mail-invite-kind">{cancelled ? 'Cancelled event' : 'Invitation'}</p>
          <h3 id={id}>{invitation.summary || '(No title)'}</h3>
        </div>
      </header>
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
            <dd>{invitation.location}</dd>
          </>
        )}
        {invitation.organizer && (
          <>
            <dt>
              <User size={14} aria-hidden="true" />
              <span className="sr-only">Organizer</span>
            </dt>
            <dd>
              {invitation.organizer.name ? `${invitation.organizer.name} <${invitation.organizer.address}>` : invitation.organizer.address}
            </dd>
          </>
        )}
      </dl>
      {invitation.clashes.length > 0 && (
        <p className="mail-invite-clash">
          <TriangleAlert size={14} aria-hidden="true" />
          <span>
            Clashes with{' '}
            {invitation.clashes
              .map((c) => `${c.summary || '(No title)'} (${formatInvitationTime(c.start, c.end, c.all_day, zone)})`)
              .join(', ')}
          </span>
        </p>
      )}
      {!cancelled && (
        <div className="mail-invite-respond">
          <div role="group" aria-label="Your answer" className="mail-invite-actions">
            {answers.map(({ status, label }) => (
              <button
                key={status}
                type="button"
                className="secondary-button"
                aria-pressed={invitation.status === status}
                aria-disabled={pending || undefined}
                onClick={() => {
                  if (!pending && invitation.status !== status) onRespond?.(status);
                }}
              >
                {label}
              </button>
            ))}
          </div>
          {!invitation.can_reply && invitation.reply_blocked_reason && (
            <p className="mail-invite-note muted">{invitation.reply_blocked_reason}</p>
          )}
        </div>
      )}
    </section>
  );
}

/** Placeholder invitation shown while the backend is built. */
export const placeholderInvitation: InvitationView = {
  method: 'request',
  summary: 'Design review',
  start: '2026-12-03T17:00:00Z',
  end: '2026-12-03T18:00:00Z',
  all_day: false,
  location: 'Room 4 / video link in description',
  organizer: { name: 'Ada Organizer', address: 'ada@example.com' },
  status: 'needs_action',
  clashes: [{ summary: 'Team sync', start: '2026-12-03T17:30:00Z', end: '2026-12-03T18:00:00Z', all_day: false }],
  can_reply: true,
};
