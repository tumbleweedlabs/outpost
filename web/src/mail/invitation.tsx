import { InviteCard, placeholderInvitation } from './invite-card';

/** The invite card above a message that carries a calendar invitation. */
export function MailInvitation({ userID: _userID, messageID: _messageID }: { userID: string; messageID: string }) {
  return <InviteCard invitation={placeholderInvitation} />;
}
