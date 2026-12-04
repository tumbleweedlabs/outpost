/*
 * The navigation rail: Search, the five apps, Settings and the profile menu.
 * It shows icons only in Mail, Notes and Drive unless pinned open (see
 * state.ts); then each entry has a tooltip with its name and shortcut. On
 * phone it becomes the bottom tab bar and top tools row.
 */
import { Link } from '@tanstack/react-router';
import { useRef } from 'react';
import {
  Activity, ChevronsUpDown, Compass, Keyboard, LogOut, PanelLeftClose, PanelLeftOpen, Pin, PinOff, Search, Settings, Shield,
} from 'lucide-react';
import { Tip } from '../components/ui/icon-button';
import { Menu, MenuItem, MenuTrigger } from '../components/ui/menu';
import { useDriveUploads } from '../drive/uploads';
import { MailRailBadge, useMailRailAriaLabel } from '../mail/shell-slots';
import { shortcutBinding, shortcutLabel, type ShortcutDefinition } from '../shortcuts/registry';
import { pillars } from './pillars';
import { isCompactRailPath, useRailExpanded, useShellState } from './state';

interface RailProps {
  userID: string;
  path: string;
  shortcuts: readonly ShortcutDefinition[];
  userName: string;
  email: string;
  isAdmin: boolean;
  signingOut: boolean;
  signOut: () => void;
}

export function Rail({ path, shortcuts, userName, email, isAdmin, signingOut, signOut }: RailProps) {
  const expanded = useRailExpanded(path);
  const compact = isCompactRailPath(path);
  const toggleRail = useShellState((s) => s.toggleRail);
  const setOverlay = useShellState((s) => s.setOverlay);
  // In Mail, Notes and Drive the toggle pins the labels open: a pin, so it
  // doesn't look like the app sidebar's panel button beside it.
  const PanelIcon = compact ? (expanded ? PinOff : Pin) : (expanded ? PanelLeftClose : PanelLeftOpen);
  const triggerLabel = compact
    ? (expanded ? 'Unpin navigation rail (icons only)' : 'Pin navigation rail open (show labels)')
    : (expanded ? 'Collapse navigation rail' : 'Expand navigation rail');
  const paletteBinding = shortcutBinding('palette.open', shortcuts);
  const initials = Array.from(userName.trim())[0]?.toUpperCase() ?? 'U';
  const mailAriaLabel = useMailRailAriaLabel('Mail');
  const { hasActivity, openActivity } = useDriveUploads();
  const profileTrigger = useRef<HTMLButtonElement>(null);

  return (
    <div className="rail" data-expanded={expanded} data-testid="navigation-rail">
      <div className="rail-brand">
        <span className="brand-mark"><Compass aria-hidden="true" size={21} strokeWidth={1.8} /></span>
        <span className="brand-label">Outpost</span>
        <Tip side="right" label={triggerLabel} shortcut={shortcutBinding('shell.toggleRail', shortcuts)}>
          <button type="button" className="icon-button rail-toggle"
            aria-label={triggerLabel} aria-expanded={expanded} data-testid="rail-toggle" onClick={() => toggleRail(path)}>
            <PanelIcon size={16} aria-hidden="true" />
          </button>
        </Tip>
      </div>
      <Tip side="right" label="Search" shortcut={paletteBinding} disabled={expanded}>
        <button type="button" className="rail-search rail-entry"
          data-testid="command-trigger" aria-label="Search and commands" onClick={() => setOverlay('palette')}>
          <Search size={18} aria-hidden="true" />
          <span className="rail-label">Search</span>
          <kbd className="rail-key">{shortcutLabel(paletteBinding)}</kbd>
        </button>
      </Tip>
      <nav className="rail-pillars" aria-label="Workspace navigation">
        {pillars.map(({ path: to, title, icon: Icon, action }) => {
          const entryLabel = to === '/mail' ? mailAriaLabel : title;
          return (
            <Tip side="right" key={to} label={entryLabel} shortcut={shortcutBinding(action, shortcuts)} disabled={expanded}>
              <Link to={to} search={to === '/drive' ? {} : undefined} className="rail-entry pillar-link" aria-label={entryLabel}
                activeProps={{ 'aria-current': 'page' }} data-testid={'nav-' + to.slice(1)}>
                <Icon size={18} aria-hidden="true" /><span className="rail-label">{title}</span>
                {to === '/mail' && <MailRailBadge />}
              </Link>
            </Tip>
          );
        })}
      </nav>
      <div className="rail-account">
        <nav className="rail-settings" aria-label="Settings navigation">
          <Tip side="right" label="User Settings" shortcut={shortcutBinding('nav.settings', shortcuts)} disabled={expanded}>
            <Link to="/settings" className="rail-entry" aria-label="User Settings">
              <Settings size={18} aria-hidden="true" /><span className="rail-label">Settings</span>
            </Link>
          </Tip>
          {isAdmin && <Tip side="right" label="Admin" disabled={expanded}>
            <Link to="/admin" className="rail-entry" aria-label="Admin" data-testid="admin-nav">
              <Shield size={18} aria-hidden="true" /><span className="rail-label">Admin</span>
            </Link>
          </Tip>}
        </nav>
        <Menu trigger={
          <MenuTrigger ref={profileTrigger} className="rail-entry profile-trigger" aria-label="Profile menu" title="Profile menu" data-testid="profile-menu">
            <span className="avatar" aria-hidden="true">{initials}</span>
            <span className="rail-label profile-name">{userName}</span>
            <ChevronsUpDown className="rail-key" size={14} aria-hidden="true" />
          </MenuTrigger>
        }>
          <div className="menu-account"><strong>{userName}</strong><span>{email}</span></div>
          {hasActivity && <MenuItem className="menu-item" onClick={() => openActivity(profileTrigger.current)}>
            <Activity size={17} aria-hidden="true" /> Activity &amp; uploads
          </MenuItem>}
          <MenuItem className="menu-item" onClick={() => setOverlay('shortcuts')}>
            <Keyboard size={17} aria-hidden="true" /> Keyboard shortcuts
          </MenuItem>
          <MenuItem className="menu-item" disabled={signingOut} onClick={signOut}>
            <LogOut size={17} aria-hidden="true" /> Sign out
          </MenuItem>
        </Menu>
      </div>
    </div>
  );
}
