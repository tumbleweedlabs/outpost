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

export function formatShortDate(iso: string): string {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const now = new Date();
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();
  if (sameDay) {
    return new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' }).format(date);
  }
  const sameYear = date.getFullYear() === now.getFullYear();
  if (sameYear) {
    return new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' }).format(date);
  }
  return new Intl.DateTimeFormat(undefined, { year: 'numeric', month: 'short', day: 'numeric' }).format(date);
}

export function formatFullDate(iso: string): string {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return new Intl.DateTimeFormat(undefined, {
    dateStyle: 'medium',
    timeStyle: 'short',
  }).format(date);
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
