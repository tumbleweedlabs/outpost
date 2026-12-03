import { Outlet, useLocation } from '@tanstack/react-router';
import { useEffect } from 'react';
import type { components } from '../api/schema';
import { SectionLayout } from '../components/ui/section-layout';
import { AppearanceSettings } from './appearance';
import { settingsGroups, settingsHashes, settingsSections } from './sections';
import './settings.css';

/** The section a settings path belongs to, or null for the section list. */
export function settingsSectionFor(pathname: string) {
  const path = pathname.replace(/\/+$/, '');
  if (path === '/settings') return null;
  return settingsSections.find((section) => path === section.to || path.startsWith(section.to + '/')) ?? null;
}

export function SettingsLayout() {
  const { pathname, hash } = useLocation();
  const section = settingsSectionFor(pathname);
  useLandOnControl(pathname, hash);
  return (
    <>
      <header className="workspace-heading settings-heading">
        <h1>{section ? section.title ?? section.label : 'User Settings'}</h1>
      </header>
      <SectionLayout title="User Settings" home="/settings" current={section?.id ?? null} fallback="profile"
        groups={settingsGroups} testID="settings-layout">
        <div className="settings-content account-page"><Outlet /></div>
      </SectionLayout>
    </>
  );
}

/*
 * A Ctrl+K result lands on a control by its hash. The section's data may still
 * be loading, so wait for the element to appear, then scroll to it and focus
 * its first control.
 */
function useLandOnControl(pathname: string, hash: string) {
  useEffect(() => {
    if (!hash || !settingsHashes.has(hash)) return;
    let done = false;
    const land = () => {
      const target = document.getElementById(hash);
      if (!target || done) return false;
      const controls = 'button, input, select, textarea, summary, a[href]';
      const focusable = target.matches(controls) ? target : target.querySelector<HTMLElement>(controls);
      // A control that is still loading is disabled; wait until it is ready.
      if (focusable?.matches(':disabled')) return false;
      done = true;
      target.scrollIntoView({ block: 'center' });
      (focusable ?? target).focus({ preventScroll: true });
      target.dataset.landed = 'true';
      window.setTimeout(() => delete target.dataset.landed, 1600);
      return true;
    };
    if (land()) return;
    const observer = new MutationObserver(() => { if (land()) observer.disconnect(); });
    observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['disabled'] });
    const stop = window.setTimeout(() => observer.disconnect(), 10_000);
    return () => { observer.disconnect(); window.clearTimeout(stop); };
  }, [pathname, hash]);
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
