/*
 * The User menu, at the top right of the Workspace Header: User Settings,
 * Admin (Admins only), Activity & uploads, Keyboard shortcuts, Light / Dark /
 * System appearance switcher, and Sign out. Its avatar wears a ring while the
 * User is in User Settings or Admin.
 */
import { Link } from '@tanstack/react-router';
import { Activity, Keyboard, LogOut, Monitor, Moon, Settings, Shield, Sun } from 'lucide-react';
import { useCallback, useContext, useRef, useState } from 'react';
import { useAppearanceMutation, type ModePref } from '../appearance/use-appearance-mutation';
import { Tip } from '../components/ui/icon-button';
import { KeyChips } from '../components/ui/key-chips';
import {
  Menu,
  MenuItem,
  MenuLinkItem,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
  MenuTrigger,
} from '../components/ui/menu';
import { showToast } from '../components/ui/toast';
import { useDriveUploads } from '../drive/uploads';
import { shortcutBinding } from '../shortcuts/registry';
import { shellNavigationProps } from './chrome';
import type { HeaderSlotProps } from './header-slots';
import { ShellShortcutActions } from './shortcut-actions';
import { UserAvatar } from './user-avatar';
import './user-menu.css';

const appearanceModes = [
  { value: 'light', label: 'Light', icon: Sun },
  { value: 'dark', label: 'Dark', icon: Moon },
  { value: 'system', label: 'System', icon: Monitor },
] as const;

function isUnder(path: string, prefix: string) {
  return path === prefix || path.startsWith(prefix + '/');
}

export function UserMenu({
  user,
  path,
  shortcuts,
  signingOut,
  signOut,
}: HeaderSlotProps & {
  signingOut: boolean;
  signOut: () => void;
}) {
  const runAction = useContext(ShellShortcutActions);
  const { hasActivity, openActivity } = useDriveUploads();
  const { appearance, pick } = useAppearanceMutation(user.id, {
    onError: (message) => showToast({ id: 'appearance-error', message, tone: 'error' }),
  });
  const trigger = useRef<HTMLButtonElement>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const suppressFinalFocus = useRef(false);
  const name = user.display_name || user.username;
  const inSettings = isUnder(path, '/settings');
  const inAdmin = isUnder(path, '/admin');

  const finalFocus = useCallback(() => {
    const suppress = suppressFinalFocus.current;
    suppressFinalFocus.current = false;
    return !suppress;
  }, []);

  return (
    <Menu
      side="bottom"
      align="end"
      sideOffset={6}
      popupProps={shellNavigationProps}
      onOpenChange={setMenuOpen}
      finalFocus={finalFocus}
      trigger={
        <Tip side="bottom" label="User menu" disabled={menuOpen}>
          <MenuTrigger
            ref={trigger}
            className="user-menu-trigger"
            aria-label="User menu"
            data-testid="profile-menu"
            data-active={inSettings || inAdmin || undefined}
          >
            <UserAvatar name={name} photoETag={user.photo_etag} />
          </MenuTrigger>
        </Tip>
      }
    >
      <div className="menu-account" data-testid="user-menu-account">
        <strong>{name}</strong>
        <span>{user.email}</span>
      </div>
      <MenuLinkItem
        className="menu-item"
        render={<Link to="/settings" />}
        aria-current={inSettings ? 'page' : undefined}
      >
        <Settings size={17} aria-hidden="true" /> User Settings
        <KeyChips binding={shortcutBinding('nav.settings', shortcuts)} />
      </MenuLinkItem>
      {user.is_admin && (
        <MenuLinkItem
          className="menu-item"
          render={<Link to="/admin" />}
          data-testid="admin-nav"
          aria-current={inAdmin ? 'page' : undefined}
        >
          <Shield size={17} aria-hidden="true" /> Admin
          <KeyChips binding={shortcutBinding('nav.admin', shortcuts)} />
        </MenuLinkItem>
      )}
      {hasActivity && (
        <MenuItem
          className="menu-item"
          onClick={() => {
            suppressFinalFocus.current = true;
            openActivity(trigger.current);
          }}
        >
          <Activity size={17} aria-hidden="true" /> Activity &amp; uploads
        </MenuItem>
      )}
      <MenuItem
        className="menu-item"
        onClick={() => {
          suppressFinalFocus.current = true;
          runAction('shell.cheatSheet');
        }}
      >
        <Keyboard size={17} aria-hidden="true" /> Keyboard shortcuts
        <KeyChips binding={shortcutBinding('shell.cheatSheet', shortcuts)} />
      </MenuItem>
      <MenuSeparator className="menu-separator" />
      <div aria-hidden="true" className="user-menu-section-label">
        Appearance
      </div>
      {/* Laid out in a compact 3-up row; Base UI Menu keeps vertical ArrowUp/ArrowDown navigation across all items. */}
      <MenuRadioGroup
        className="user-menu-appearance"
        value={appearance.mode}
        onValueChange={(value) => pick({ mode: value as ModePref })}
        aria-label="Appearance"
        data-testid="user-menu-appearance"
      >
        {appearanceModes.map(({ value, label, icon: Icon }) => (
          <MenuRadioItem
            key={value}
            value={value}
            className="user-menu-appearance-option"
            data-testid={`user-menu-appearance-${value}`}
          >
            <Icon size={14} aria-hidden="true" />
            <span>{label}</span>
          </MenuRadioItem>
        ))}
      </MenuRadioGroup>
      <MenuSeparator className="menu-separator" />
      <MenuItem className="menu-item" disabled={signingOut} onClick={signOut}>
        <LogOut size={17} aria-hidden="true" /> Sign out
      </MenuItem>
    </Menu>
  );
}
