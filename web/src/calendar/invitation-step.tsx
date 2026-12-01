import { useId } from 'react';
import { useMailAccounts } from '../settings/mail';
import { cannotSendReason, identityLabel, useMailIdentities, useOwnName, type MailIdentity } from '../mail/identities';
import { attendeeKey } from './attendees';
import './invitations.css';

// Who an event change emails, by message: new attendees get an invitation,
// attendees who stay get an update when something they would care about
// changed, and removed attendees get a cancellation. Deleting the event
// cancels it for everyone. The server works out the same groups when it
// sends; this list is what the User is asked about.
export interface InvitationPlan {
  invite: string[];
  update: string[];
  cancel: string[];
}

export function invitationPlan(before: string[], after: string[], { changed, deleting }: { changed: boolean; deleting: boolean }): InvitationPlan {
  if (deleting) return { invite: [], update: [], cancel: before };
  const had = new Set(before.map(attendeeKey));
  const has = new Set(after.map(attendeeKey));
  return {
    invite: after.filter((email) => !had.has(attendeeKey(email))),
    update: changed ? after.filter((email) => had.has(attendeeKey(email))) : [],
    cancel: before.filter((email) => !has.has(attendeeKey(email))),
  };
}

export function planIsEmpty(plan: InvitationPlan) {
  return plan.invite.length + plan.update.length + plan.cancel.length === 0;
}

// The identities a Calendar invitation can be sent from: those of accounts
// that send mail and are not paused. Undefined while they load.
export function useInvitationSenders(userID: string): MailIdentity[] | undefined {
  const accounts = useMailAccounts(userID).data;
  const identities = useMailIdentities(userID).data;
  if (!accounts || !identities) return undefined;
  const sending = new Set(accounts.filter((account) => cannotSendReason(account) === '').map(({ id }) => id));
  return identities.filter(({ account_id }) => sending.has(account_id));
}

// The default From for an invitation: the identity that already organizes
// the event, else the first account's primary address.
export function defaultSender(senders: MailIdentity[], organizer?: string) {
  const own = organizer ? senders.find(({ email }) => attendeeKey(email) === attendeeKey(organizer)) : undefined;
  return own ?? senders.find(({ is_primary }) => is_primary) ?? senders[0];
}

function Recipients({ label, emails }: { label: string; emails: string[] }) {
  if (emails.length === 0) return null;
  return <><dt>{label}</dt><dd>{emails.join(', ')}</dd></>;
}

// The question asked before an event with attendees is saved or deleted:
// email them, and from which address. "Don't send" still saves the event.
export function InvitationStep({ plan, senders, senderID, onSender }: {
  plan: InvitationPlan;
  senders: MailIdentity[];
  senderID: string;
  onSender: (id: string) => void;
}) {
  const id = useId();
  const ownName = useOwnName();
  return (
    <div className="calendar-invitation-step">
      <p>Outpost can email the attendees so the event shows up in their own calendars.</p>
      <dl className="calendar-invitation-recipients">
        <Recipients label="Invitation" emails={plan.invite} />
        <Recipients label="Update" emails={plan.update} />
        <Recipients label="Cancellation" emails={plan.cancel} />
      </dl>
      <label htmlFor={id}>Send from</label>
      {senders.length === 1 && senders[0]
        ? <output id={id}>{identityLabel(senders[0], ownName)}</output>
        : <select id={id} value={senderID} onChange={(change) => onSender(change.currentTarget.value)}>
          {senders.map((sender) => <option key={sender.id} value={sender.id}>{identityLabel(sender, ownName)}</option>)}
        </select>}
    </div>
  );
}

// Shown in the editor when the event has attendees but no Mail Account can
// send: the event saves as usual and nobody is emailed.
export function NoSenderNotice() {
  return <small className="calendar-invitation-notice" role="note">
    No Mail Account can send mail, so attendees won't be emailed. Add one in Settings → Mail.
  </small>;
}
