import { Link } from '@tanstack/react-router';
import { Settings, type LucideIcon } from 'lucide-react';
import './sidebar-settings-link.css';

export interface SidebarSettingsLinkProps {
  /** User Settings path, e.g. '/settings/mail', '/settings/notes', '/settings/storage'. */
  to: string;
  /** Quiet link text shown at the bottom of the Pillar sidebar, e.g. 'Mail settings'. */
  label: string;
  /** Optional icon override; defaults to Lucide Settings at 16px / 1.5 stroke. */
  icon?: LucideIcon;
  /** Optional data-testid for browser tests (e.g. 'mail-settings-link'). */
  testID?: string;
  className?: string;
}

/**
 * Quiet bottom-of-sidebar link from a Pillar straight to its User Settings
 * section. Navigates via normal history push so browser Back returns to the
 * same Pillar view.
 */
export function SidebarSettingsLink({
  to,
  label,
  icon: Icon = Settings,
  testID,
  className,
}: SidebarSettingsLinkProps) {
  return (
    <Link
      to={to}
      className={'sidebar-settings-link' + (className ? ' ' + className : '')}
      data-testid={testID}
    >
      <Icon size={16} strokeWidth={1.5} aria-hidden="true" />
      <span>{label}</span>
    </Link>
  );
}
