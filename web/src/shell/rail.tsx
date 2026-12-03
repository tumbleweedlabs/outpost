import { Link } from '@tanstack/react-router';
import { useRef } from 'react';
import {
  Activity, ChevronsUpDown, Compass, Keyboard, LogOut, PanelLeftClose, PanelLeftOpen, Search, Settings, Shield,
} from 'lucide-react';
import { Menu, MenuItem, MenuTrigger } from '../components/ui/menu';
import { useDriveUploads } from '../drive/uploads';
import { MailRailBadge, useMailRailAriaLabel } from '../mail/shell-slots';
import { shortcutLabel } from '../shortcuts/registry';
import { pillars } from './pillars';
import { useShellState } from './state';

interface RailProps {
  userID: string;
  paletteBinding: string;
  userName: string;
  email: string;
  isAdmin: boolean;
  signingOut: boolean;
  signOut: () => void;
}

export function Rail({ userID, paletteBinding, userName, email, isAdmin, signingOut, signOut }: RailProps) {
  const expanded = useShellState((s) => s.railExpanded);
  const toggleRail = useShellState((s) => s.toggleRail);
  const setOverlay = useShellState((s) => s.setOverlay);
  const PanelIcon = expanded ? PanelLeftClose : PanelLeftOpen;
  const triggerLabel = expanded ? 'Collapse navigation rail' : 'Expand navigation rail';
  const initials = Array.from(userName.trim())[0]?.toUpperCase() ?? 'U';
  const mailAriaLabel = useMailRailAriaLabel('Mail');
  const { hasActivity, openActivity } = useDriveUploads();
  const profileTrigger = useRef<HTMLButtonElement>(null);

  return (
    <div className="rail" data-expanded={expanded} data-testid="navigation-rail">
      <div className="rail-brand">
        <span className="brand-mark"><Compass aria-hidden="true" size={21} strokeWidth={1.8} /></span>
        <span className="brand-label">Outpost</span>
        <button type="button" className="icon-button rail-toggle" title={triggerLabel}
          aria-label={triggerLabel} aria-expanded={expanded} data-testid="rail-toggle" onClick={toggleRail}>
          <PanelIcon size={16} aria-hidden="true" />
        </button>
      </div>
      <button type="button" className="rail-search rail-entry" title="Search and commands"
        data-testid="command-trigger" aria-label="Search and commands" onClick={() => setOverlay('palette')}>
        <Search size={18} aria-hidden="true" />
        <span className="rail-label">Search</span>
        <kbd className="rail-key">{shortcutLabel(paletteBinding)}</kbd>
      </button>
      <nav className="rail-pillars" aria-label="Workspace navigation">
        {pillars.map(({ path, title, icon: Icon }) => {
          const entryLabel = path === '/mail' ? mailAriaLabel : title;
          return (
            <Link key={path} to={path} search={path === '/drive' ? {} : undefined} className="rail-entry pillar-link" title={entryLabel} aria-label={entryLabel}
              activeProps={{ 'aria-current': 'page' }} data-testid={'nav-' + path.slice(1)}>
              <Icon size={18} aria-hidden="true" /><span className="rail-label">{title}</span>
              {path === '/mail' && <MailRailBadge />}
            </Link>
          );
        })}
      </nav>
      <div className="rail-account">
        <nav className="rail-settings" aria-label="Settings navigation">
          <Link to="/settings" className="rail-entry" title="User Settings" aria-label="User Settings">
            <Settings size={18} aria-hidden="true" /><span className="rail-label">Settings</span>
          </Link>
          {isAdmin && <Link to="/admin" className="rail-entry" title="Admin" aria-label="Admin" data-testid="admin-nav">
            <Shield size={18} aria-hidden="true" /><span className="rail-label">Admin</span>
          </Link>}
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
