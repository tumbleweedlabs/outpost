/*
 * The User menu, at the top right of the Workspace Header: User Settings,
 * Admin (Admins only), Activity & uploads, Keyboard shortcuts and Sign out.
 * Its avatar wears a ring while the User is in User Settings or Admin.
 */
import { Link } from '@tanstack/react-router';
import { Activity, Keyboard, LogOut, Settings, Shield } from 'lucide-react';
import { useContext, useRef } from 'react';
import { KeyChips } from '../components/ui/key-chips';
import { Menu, MenuItem, MenuLinkItem, MenuSeparator, MenuTrigger } from '../components/ui/menu';
import { useDriveUploads } from '../drive/uploads';
import { shortcutBinding } from '../shortcuts/registry';
import { shellNavigationProps } from './chrome';
import type { HeaderSlotProps } from './header-slots';
import { ShellShortcutActions } from './shortcut-actions';
import { UserAvatar } from './user-avatar';
import './user-menu.css';

function isUnder(path: string, prefix: string) {
  return path === prefix || path.startsWith(prefix + '/');
}

export function UserMenu({ user, path, shortcuts, signingOut, signOut }: HeaderSlotProps & {
  signingOut: boolean;
  signOut: () => void;
}) {
  const runAction = useContext(ShellShortcutActions);
  const { hasActivity, openActivity } = useDriveUploads();
  const trigger = useRef<HTMLButtonElement>(null);
  const name = user.display_name || user.username;
  const inSettings = isUnder(path, '/settings');
  const inAdmin = isUnder(path, '/admin');

  return (
    <Menu side="bottom" align="end" sideOffset={6} popupProps={shellNavigationProps} trigger={
      <MenuTrigger ref={trigger} className="user-menu-trigger" aria-label="User menu" title="User menu"
        data-testid="profile-menu" data-active={inSettings || inAdmin || undefined}>
        <UserAvatar name={name} photoETag={user.photo_etag} />
      </MenuTrigger>
    }>
      <div className="menu-account" data-testid="user-menu-account"><strong>{name}</strong><span>{user.email}</span></div>
      <MenuLinkItem className="menu-item" render={<Link to="/settings" />} aria-current={inSettings ? 'page' : undefined}>
        <Settings size={17} aria-hidden="true" /> User Settings
        <KeyChips binding={shortcutBinding('nav.settings', shortcuts)} />
      </MenuLinkItem>
      {user.is_admin && <MenuLinkItem className="menu-item" render={<Link to="/admin" />} data-testid="admin-nav"
        aria-current={inAdmin ? 'page' : undefined}>
        <Shield size={17} aria-hidden="true" /> Admin
      </MenuLinkItem>}
      {hasActivity && <MenuItem className="menu-item" onClick={() => openActivity(trigger.current)}>
        <Activity size={17} aria-hidden="true" /> Activity &amp; uploads
      </MenuItem>}
      <MenuItem className="menu-item" onClick={() => runAction('shell.cheatSheet')}>
        <Keyboard size={17} aria-hidden="true" /> Keyboard shortcuts
        <KeyChips binding={shortcutBinding('shell.cheatSheet', shortcuts)} />
      </MenuItem>
      <MenuSeparator className="menu-separator" />
      <MenuItem className="menu-item" disabled={signingOut} onClick={signOut}>
        <LogOut size={17} aria-hidden="true" /> Sign out
      </MenuItem>
    </Menu>
  );
}
