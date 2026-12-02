import { Link, Outlet } from '@tanstack/react-router';
import type { components } from '../api/schema';
import { AppearanceSettings } from './appearance';
import './settings.css';

export function SettingsLayout() {
  return (
    <>
      <header className="workspace-heading"><h1>User Settings</h1></header>
      <nav className="account-nav" aria-label="User Settings sections">
        <Link to="/settings" activeOptions={{ exact: true }}>Profile &amp; Appearance</Link>
        <Link to="/settings/storage">Storage</Link>
        <Link to="/settings/mail">Mail</Link>
        <Link to="/settings/notes">Notes</Link>
        <Link to="/settings/notifications">Notifications</Link>
        <Link to="/settings/sync-dav">Sync &amp; DAV</Link>
        <Link to="/settings/security" activeOptions={{ exact: true }}>Security</Link>
        <Link to="/settings/security/activity">Security Activity</Link>
        <Link to="/settings/shortcuts">Keyboard Shortcuts</Link>
      </nav>
      <div className="work-surface settings-surface account-page"><Outlet /></div>
    </>
  );
}

export function ProfileAndAppearance({ user }: { user: components['schemas']['UserProfileResponse'] }) {
  return (
    <>
      <section className="settings-group" aria-labelledby="profile-title" data-testid="profile-settings">
        <h2 id="profile-title">Profile</h2>
        <dl className="profile-details">
          <div><dt>Display name</dt><dd>{user.display_name}</dd></div>
          <div><dt>Username</dt><dd>{user.username}</dd></div>
          <div><dt>Email</dt><dd>{user.email}</dd></div>
        </dl>
      </section>
      <AppearanceSettings userID={user.id} />
    </>
  );
}
