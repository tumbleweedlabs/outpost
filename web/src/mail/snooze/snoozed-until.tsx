import { Clock } from 'lucide-react';
import { useDateTimePreferences } from '../../lib/date-time';
import { formatWakeAt } from './snooze-times';
import './snooze.css';

/** "Until Mon, Dec 7, 9:00 AM" on a row in the Snoozed view. */
export function SnoozedUntil({ at, zone }: { at: string; zone: string }) {
  const dateTimePrefs = useDateTimePreferences();
  return (
    <span className="mail-row-snoozed">
      <Clock size={12} aria-hidden="true" />
      <time dateTime={at}>Until {formatWakeAt(new Date(at), zone, dateTimePrefs)}</time>
    </span>
  );
}
