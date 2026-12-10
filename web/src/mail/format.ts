import {
  formatCompactTimestamp,
  formatDateTime,
  type DateTimePrefsInput,
} from '../lib/date-time';
import type { MailAddress } from './api';

export function formatAddressDisplay(addr?: MailAddress | null): string {
  if (!addr) return 'Unknown sender';
  return addr.name?.trim() || addr.address?.trim() || 'Unknown sender';
}

export function formatAddressList(addrs?: MailAddress[] | null): string {
  if (!addrs || addrs.length === 0) return '';
  return addrs
    .map((a) => (a.name?.trim() ? `${a.name.trim()} <${a.address}>` : a.address))
    .join(', ');
}

export function senderInitial(addr?: MailAddress | null): string {
  const label = formatAddressDisplay(addr);
  return Array.from(label)[0]?.toUpperCase() ?? 'M';
}

export function formatShortDate(iso: string, prefs?: DateTimePrefsInput, now?: Date): string {
  if (!iso) return '';
  return formatCompactTimestamp(iso, prefs, now) || iso;
}

export function formatFullDate(iso: string, prefs?: DateTimePrefsInput): string {
  if (!iso) return '';
  return formatDateTime(iso, prefs, { style: 'medium' }) || iso;
}
