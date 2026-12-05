import { Send } from 'lucide-react';
import { useOutbox } from './outbox';
import './outbox.css';

// The Outbox entry in the Mail sidebar. It shows only while a message is
// waiting to leave, and turns red when one of them failed.
export function OutboxNavItem({ userID, active, onSelect }: { userID: string; active: boolean; onSelect: () => void }) {
  const entries = useOutbox(userID).data ?? [];
  if (entries.length === 0) return null;
  const failed = entries.filter((entry) => entry.status === 'failed').length;
  return (
    <nav className="mail-nav-section" aria-label="Outbox">
      <ul className="mail-nav-list">
        <li>
          <button
            type="button"
            className="mail-nav-item outbox-nav-item"
            data-testid="mail-outbox-nav"
            data-failed={failed > 0 ? '' : undefined}
            aria-current={active ? 'page' : undefined}
            onClick={onSelect}
          >
            <Send size={16} strokeWidth={1.5} aria-hidden="true" />
            <span className="mail-nav-label">Outbox</span>
            <span className="mail-nav-count" aria-label={failed > 0 ? `${failed} failed` : `${entries.length} waiting`}>
              {failed > 0 ? failed : entries.length}
            </span>
          </button>
        </li>
      </ul>
    </nav>
  );
}
