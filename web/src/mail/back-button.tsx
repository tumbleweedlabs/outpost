import { ChevronLeft } from 'lucide-react';

/**
 * Back from a message to the list it came from, named for that list:
 * "Back to Inbox". On a phone it reads "‹ Inbox".
 */
export function MailBackButton({ to, onClick }: { to: string; onClick: () => void }) {
  return (
    <button type="button" className="secondary-button mail-back-button" onClick={onClick}>
      <ChevronLeft size={18} aria-hidden="true" />
      <span>
        <span className="mail-back-prefix">Back to </span>
        {to}
      </span>
    </button>
  );
}
